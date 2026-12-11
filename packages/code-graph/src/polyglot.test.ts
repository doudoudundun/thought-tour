import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCallHierarchy } from "@thought-tour/shared";
import { scanCodeGraph } from "./analyzer.js";

const roots: string[] = [];

afterEach(async () => {
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

describe("polyglot Swift, Dart, PHP, and Ruby code-graph extraction & Call Hierarchy", () => {
  it("extracts symbols, resolves cross-file imports, and builds Call Hierarchy for Swift", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".swift-fixture-"));
    roots.push(root);
    await mkdir(join(root, "Sources/Core"), { recursive: true });
    await mkdir(join(root, "Sources/App"), { recursive: true });
    await writeFile(join(root, "Package.swift"), "// swift-tools-version:5.9\n", "utf8");
    await writeFile(
      join(root, "Sources/Core/Auth.swift"),
      [
        "public struct TokenValidator {",
        "    public func validate(token: String) -> Bool { return !token.isEmpty }",
        "}",
        "public func verifyToken(raw: String) -> Bool { return !raw.isEmpty }"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      join(root, "Sources/App/Main.swift"),
      [
        "import Core",
        "public actor AppRunner {",
        "    public func boot() -> Bool {",
        '        return verifyToken(raw: "abc")',
        "    }",
        "}"
      ].join("\n"),
      "utf8"
    );

    const graph = await scanCodeGraph(root);
    const authNode = graph.nodes.find((n) => n.id === "Sources/Core/Auth.swift");
    const mainNode = graph.nodes.find((n) => n.id === "Sources/App/Main.swift");
    expect(authNode?.language).toBe("swift");
    expect(authNode?.symbols.map((s) => s.name)).toContain("TokenValidator");
    expect(authNode?.symbols.map((s) => s.name)).toContain("TokenValidator.validate");
    expect(authNode?.symbols.map((s) => s.name)).toContain("verifyToken");
    expect(mainNode?.symbols.map((s) => s.name)).toContain("AppRunner.boot");
    expect(
      graph.edges.some((e) => e.source === "Sources/App/Main.swift" && e.target === "Sources/Core/Auth.swift")
    ).toBe(true);

    const hierarchy = computeCallHierarchy(graph, "Sources/Core/Auth.swift", "verifyToken");
    expect(hierarchy.incoming.some((c) => c.file === "Sources/App/Main.swift" && c.symbol === "AppRunner.boot")).toBe(true);
  });

  it("extracts symbols, resolves package: and relative imports, and builds Call Hierarchy for Dart", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".dart-fixture-"));
    roots.push(root);
    await mkdir(join(root, "lib/core"), { recursive: true });
    await writeFile(join(root, "pubspec.yaml"), "name: demo_flutter\nversion: 1.0.0\n", "utf8");
    await writeFile(
      join(root, "lib/core/token.dart"),
      [
        "class TokenService {",
        "  bool check(String s) => s.isNotEmpty;",
        "}",
        "bool parseToken(String raw) { return raw.isNotEmpty; }"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      join(root, "lib/main.dart"),
      [
        "import 'package:demo_flutter/core/token.dart';",
        "void runAppEntry() {",
        "  parseToken('hello');",
        "}"
      ].join("\n"),
      "utf8"
    );

    const graph = await scanCodeGraph(root);
    expect(graph.nodes.find((n) => n.id === "lib/core/token.dart")?.language).toBe("dart");
    expect(
      graph.edges.some((e) => e.source === "lib/main.dart" && e.target === "lib/core/token.dart")
    ).toBe(true);
    const hierarchy = computeCallHierarchy(graph, "lib/core/token.dart", "parseToken");
    expect(hierarchy.incoming.some((c) => c.file === "lib/main.dart" && c.symbol === "runAppEntry")).toBe(true);
  });

  it("extracts symbols, resolves PSR-4 namespaces, and builds Call Hierarchy for PHP", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".php-fixture-"));
    roots.push(root);
    await mkdir(join(root, "src/Auth"), { recursive: true });
    await writeFile(
      join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
      "utf8"
    );
    await writeFile(
      join(root, "src/Auth/Guard.php"),
      [
        "<?php",
        "namespace App\\Auth;",
        "class Guard {",
        "  public static function verify(string $t): bool { return strlen($t) > 0; }",
        "}"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      join(root, "src/Controller.php"),
      [
        "<?php",
        "namespace App;",
        "use App\\Auth\\Guard;",
        "class Controller {",
        "  public function handle(): bool {",
        "    return Guard::verify('tok');",
        "  }",
        "}"
      ].join("\n"),
      "utf8"
    );

    const graph = await scanCodeGraph(root);
    expect(graph.nodes.find((n) => n.id === "src/Auth/Guard.php")?.language).toBe("php");
    expect(
      graph.edges.some((e) => e.source === "src/Controller.php" && e.target === "src/Auth/Guard.php")
    ).toBe(true);
    const hierarchy = computeCallHierarchy(graph, "src/Auth/Guard.php", "Guard.verify");
    expect(hierarchy.incoming.some((c) => c.file === "src/Controller.php" && c.symbol === "Controller.handle")).toBe(true);
  });

  it("extracts symbols, resolves require_relative, and builds Call Hierarchy for Ruby", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".ruby-fixture-"));
    roots.push(root);
    await mkdir(join(root, "lib"), { recursive: true });
    await writeFile(join(root, "Gemfile"), 'source "https://rubygems.org"\n', "utf8");
    await writeFile(
      join(root, "lib/validator.rb"),
      [
        "module Validator",
        "  def self.check_token(raw)",
        "    !raw.empty?",
        "  end",
        "end"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      join(root, "lib/server.rb"),
      [
        "require_relative 'validator'",
        "class Server",
        "  def serve(req)",
        "    Validator.check_token(req)",
        "  end",
        "end"
      ].join("\n"),
      "utf8"
    );

    const graph = await scanCodeGraph(root);
    expect(graph.nodes.find((n) => n.id === "lib/validator.rb")?.language).toBe("ruby");
    expect(
      graph.edges.some((e) => e.source === "lib/server.rb" && e.target === "lib/validator.rb")
    ).toBe(true);
    const hierarchy = computeCallHierarchy(graph, "lib/validator.rb", "Validator.check_token");
    expect(hierarchy.incoming.some((c) => c.file === "lib/server.rb" && c.symbol === "Server.serve")).toBe(true);
  });
});
