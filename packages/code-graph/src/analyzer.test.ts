import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeBlastRadius, findSymbolReferences, refreshRepositoryGraphFiles, scanCodeGraph } from "./analyzer.js";
import { detectLanguage, scanRepositoryFiles } from "./scanner.js";

const tempDirs: string[] = [];

async function tryFileSymlink(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link);
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") {
      return false;
    }
    throw err;
  }
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".fixture-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("code-graph analyzer", () => {
  it("refreshes symbols and edges for edited, created and deleted files using cached metadata", async () => {
    const root = await fixture();
    await mkdir(join(root, "src"));
    await Promise.all([
      writeFile(join(root, "src/edited.ts"), "export const old = 0;"),
      writeFile(join(root, "src/helper.ts"), "export const helper = 1;"),
      writeFile(join(root, "src/consumer.ts"), 'import { added } from "./added.js";'),
      writeFile(join(root, "src/deleted.ts"), "export const deleted = 1;")
    ]);
    const previous = await scanCodeGraph(root);
    expect(await refreshRepositoryGraphFiles(previous, [])).toBe(previous);
    expect(await refreshRepositoryGraphFiles(previous, ["../outside.ts", ".env.local.ts", "dist/ignored.ts"])).toBe(previous);

    await Promise.all([
      writeFile(join(root, "src/edited.ts"), 'import { helper } from "./helper.js"; export function updated() { return helper; }'),
      writeFile(join(root, "src/added.ts"), "export const added = 1;"),
      rm(join(root, "src/deleted.ts")),
      writeFile(join(root, ".env.local.ts"), "export const secret = 1;")
    ]);
    const outside = await fixture();
    await writeFile(join(outside, "outside.ts"), "export const escaped = true;");
    await symlink(outside, join(root, "linked"), "junction");
    const graph = await refreshRepositoryGraphFiles(previous, [
      "./src\\edited.ts", "src/edited.ts", "src/added.ts", "src/deleted.ts", ".env.local.ts", "linked/outside.ts"
    ]);
    expect(graph.nodes.map(({ id }) => id).sort()).toEqual([
      "src/added.ts", "src/consumer.ts", "src/edited.ts", "src/helper.ts"
    ]);
    expect(graph.nodes.find(({ id }) => id === "src/edited.ts")?.symbols).toContainEqual(
      expect.objectContaining({ name: "updated", kind: "function", exported: true })
    );
    expect(graph.nodes.find(({ id }) => id === "src/added.ts")?.symbols).toContainEqual(expect.objectContaining({ name: "added" }));
    expect(graph.edges.map(({ id }) => id).sort()).toEqual(["src/consumer.ts->src/added.ts", "src/edited.ts->src/helper.ts"]);
    expect(graph.cacheStats).toMatchObject({ mode: "warm-partial", reusedFiles: 2, reparsedFiles: 2, removedFiles: 1 });
  });

  it("resolves TypeScript paths, JS substitutions and baseUrl through the closest config", async () => {
    const root = await fixture();
    await mkdir(join(root, "src/lib"), { recursive: true });
    await mkdir(join(root, "apps/child/lib"), { recursive: true });
    await mkdir(join(root, "fallback"), { recursive: true });
    const sources = {
      "tsconfig.json": '{ // JSON comments and trailing commas are valid here\n "compilerOptions": { "baseUrl": "src", "paths": { "@scope/*/api": ["missing/*", "lib/*.js"], "exact": ["lib/service.ts"], }, }, }',
      "tsconfig.build.json": "{}",
      "src/index.ts": 'import { x } from "@scope/service/api"; import { y } from "lib/base"; import { z } from "exact";',
      "src/lib/service.ts": "export const x = true;",
      "src/lib/base.ts": "export const y = true;",
      "apps/child/jsconfig.json": '{"compilerOptions":{"paths":{"@scope/*/api":["lib/*.js"]}}}',
      "apps/child/index.js": 'import { x } from "@scope/service/api";',
      "apps/child/lib/service.ts": "export const x = false;",
      "fallback/tsconfig.json": "{",
      "fallback/index.ts": 'import { x } from "@scope/service/api";'
    };
    await Promise.all(Object.entries(sources).map(([name, content]) => writeFile(join(root, name), content)));
    const scan = await scanRepositoryFiles(root, 1);
    expect(scan.manifests.map(({ relPath }) => relPath)).toEqual(expect.arrayContaining([
      "tsconfig.json", "tsconfig.build.json", "apps/child/jsconfig.json", "fallback/tsconfig.json"
    ]));
    const graph = await scanCodeGraph(root);
    expect(graph.edges.map(({ id }) => id).sort()).toEqual([
      "apps/child/index.js->apps/child/lib/service.ts",
      "fallback/index.ts->src/lib/service.ts",
      "src/index.ts->src/lib/base.ts",
      "src/index.ts->src/lib/service.ts"
    ]);
  });

  it("detects stylesheet, markup and configuration languages without indexing them in the graph", async () => {
    const root = await fixture();
    const languages = { "theme.CSS": "css", "index.html": "html", "legacy.htm": "html", "app.yml": "yaml", "app.yaml": "yaml" };
    for (const [name, language] of Object.entries(languages)) {
      expect(detectLanguage(name)).toBe(language);
      await writeFile(join(root, name), "fixture");
    }
    await writeFile(join(root, "index.ts"), "export const entry = true;");
    expect((await scanCodeGraph(root)).nodes.map((node) => node.id)).toEqual(["index.ts"]);
  });

  it("scans TS + Python fixture, resolves ESM .js->.ts imports, computes PageRank & Blast Radius", async () => {
    const root = await fixture();

    await mkdir(join(root, "src/core"), { recursive: true });
    await mkdir(join(root, "src/api"), { recursive: true });
    await mkdir(join(root, "scripts"), { recursive: true });

    await writeFile(
      join(root, "src/core/store.ts"),
      `export interface Item { id: string }\nexport function getItem(id: string): Item {\n  return { id };\n}\n`
    );
    await writeFile(
      join(root, "src/core/service.ts"),
      `import { getItem } from "./store.js";\nexport function loadSummary(id: string) {\n  return getItem(id).id;\n}\n`
    );
    await writeFile(
      join(root, "src/api/handler.ts"),
      `import { loadSummary } from "../core/service.js";\nexport const handle = (id: string) => loadSummary(id);\n`
    );
    await writeFile(
      join(root, "src/index.ts"),
      `import { handle } from "./api/handler.js";\nexport function main() {\n  return handle("1");\n}\n`
    );
    await writeFile(
      join(root, "scripts/helper.py"),
      `def compute(x):\n    return x + 1\n`
    );
    await writeFile(
      join(root, "scripts/run.py"),
      `from helper import compute\n\ndef run():\n    return compute(2)\n`
    );

    const graph = await scanCodeGraph(root);

    expect(graph.nodes.length).toBe(6);
    expect(graph.modules.length).toBeGreaterThanOrEqual(2);
    expect(graph.entryPoints).toContain("src/index.ts");

    // Verify ESM .js -> .ts resolution
    const edgeIds = new Set(graph.edges.map((e) => e.id));
    expect(edgeIds.has("src/core/service.ts->src/core/store.ts")).toBe(true);
    expect(edgeIds.has("src/api/handler.ts->src/core/service.ts")).toBe(true);
    expect(edgeIds.has("src/index.ts->src/api/handler.ts")).toBe(true);

    // Verify symbols & line ranges
    const storeNode = graph.nodes.find((n) => n.id === "src/core/store.ts");
    expect(storeNode?.symbols.map((s) => s.name)).toContain("getItem");
    expect(storeNode?.inDegree).toBe(1);

    const pyHelper = graph.nodes.find((n) => n.id === "scripts/helper.py");
    expect(pyHelper?.symbols[0]).toMatchObject({
      name: "compute",
      kind: "function",
      startLine: 1
    });

    // Verify layout coordinates are assigned
    for (const node of graph.nodes) {
      expect(node.x).toBeGreaterThan(0);
      expect(node.y).toBeGreaterThan(0);
    }

    // Verify Blast Radius of store.ts reaches service -> handler -> index
    const blast = computeBlastRadius(graph, "src/core/store.ts", 4);
    expect(blast.directDownstream).toEqual(["src/core/service.ts"]);
    expect(blast.downstream).toEqual(
      expect.arrayContaining([
        "src/core/service.ts",
        "src/api/handler.ts",
        "src/index.ts"
      ])
    );
    expect(blast.upstream).toEqual([]);
  });

  it("resolves Python package imports and Go import blocks without parsing comments as code", async () => {
    const root = await fixture();
    await Promise.all(["scripts/pkg", "internal/store", "cmd"].map((path) => mkdir(join(root, path), { recursive: true })));
    await Promise.all(Object.entries({
      "go.mod": "module example.com/repo\n",
      "internal/store/store.go": [
        "package store", "type Store struct {", "  item string", "}", "",
        "func (s *Store) Load() string {", '  return "}" // {', "}"
      ].join("\n"),
      "internal/store/store_test.go": "package store\n",
      "cmd/main.go": [
        "package main", "import (", '  // "example.com/repo/cmd"',
        '  s "example.com/repo/internal/store"', ")", "func main() {}"
      ].join("\n"),
      "scripts/pkg/__init__.py": "",
      "scripts/pkg/helper.py": "def load():\n    return 1\n",
      "scripts/pkg/run.py": [
        '"""', "from . import fictitious", '"""', "from . import (", "    helper,  # actual local module", ")",
        "class C:", "    async def method(", "        self,", "    ):", "        def nested():",
        "            return helper.load()", "        return nested()"
      ].join("\n"),
      "scripts/pkg/fictitious.py": "def value(): pass\n"
    }).map(([path, content]) => writeFile(join(root, path), content)));
    const graph = await scanCodeGraph(join(root, "."));
    expect(graph.edges.map((edge) => edge.id)).toEqual(expect.arrayContaining([
      "cmd/main.go->internal/store/store.go", "scripts/pkg/run.py->scripts/pkg/helper.py"
    ]));
    expect(graph.edges).toHaveLength(2);
    expect(graph.nodes.find((node) => node.id === "internal/store/store.go")?.symbols).toMatchObject([
      { name: "Store", startLine: 2, endLine: 4 },
      { name: "Load", kind: "method", startLine: 6, endLine: 8 }
    ]);
    expect(graph.nodes.find((node) => node.id === "scripts/pkg/run.py")?.symbols).toMatchObject([
      { name: "C", kind: "class", endLine: 13 },
      { name: "method", kind: "method", endLine: 13 },
      { name: "nested", kind: "function", endLine: 12 }
    ]);
  });

  it("handles import cycles, rank stability, large files and symlink exclusions", async () => {
    const root = await fixture();
    await writeFile(join(root, "a.cts"), 'import b = require("./b.cjs");\nexport const a = b;');
    await writeFile(join(root, "b.cts"), 'import { a } from "./a.cjs";\nexport default a;');
    await writeFile(join(root, "index.ts"), " ".repeat(513 * 1024));
    await tryFileSymlink(join(root, "a.cts"), join(root, "link.cts"));
    const scan = await scanRepositoryFiles(root, 1);
    expect(scan.files.map((file) => file.relPath)).toEqual(["a.cts"]);
    expect(scan.truncated).toBe(true);
    const graph = await scanCodeGraph(root);
    expect(graph.nodes.map(({ id, pageRank }) => ({ id, pageRank }))).toEqual([
      { id: "a.cts", pageRank: 1 }, { id: "b.cts", pageRank: 1 }
    ]);
    expect(computeBlastRadius(graph, "a.cts")).toMatchObject({
      directDownstream: ["b.cts"], downstream: ["b.cts"], upstream: ["b.cts"]
    });
    expect(computeBlastRadius(graph, "a.cts", 0)).toMatchObject({
      directDownstream: [], downstream: [], upstream: []
    });
  });

  it("extracts TS symbol signatures, AST symbol references, and repo architecture blueprint", async () => {
    const root = await fixture();
    await Promise.all([
      mkdir(join(root, "packages/shared/src"), { recursive: true }),
      mkdir(join(root, "apps/server/src"), { recursive: true }),
      mkdir(join(root, "apps/web/src"), { recursive: true })
    ]);
    await Promise.all(Object.entries({
      "README.md": "# Fixture Monorepo\n\nEnd-to-end architecture fixture for testing blueprint synthesis.\n",
      "package.json": JSON.stringify({ name: "fixture-root", description: "Root fixture" }),
      "packages/shared/package.json": JSON.stringify({ name: "@fx/shared", description: "Shared data contracts" }),
      "packages/shared/src/types.ts": "export interface Widget {\n  id: string;\n  label: string;\n}\nexport function formatWidget(widget: Widget): string {\n  return widget.id;\n}\n",
      "packages/shared/src/index.ts": 'export * from "./types.js";\n',
      "apps/server/package.json": JSON.stringify({ name: "@fx/server", description: "Server orchestration runtime" }),
      "apps/server/src/state.ts": [
        'import { formatWidget, type Widget } from "@fx/shared";',
        "export class StateStore {",
        "  render(item: Widget): string {",
        "    return formatWidget(item);",
        "  }",
        "}",
        "export function createState(widget: Widget): string {",
        "  const shadowed = (formatWidget: number) => formatWidget + 1;",
        "  void shadowed(1);",
        "  return formatWidget(widget);",
        "}"
      ].join("\n"),
      "apps/server/src/server.ts": [
        'import * as stateMod from "./state.js";',
        "export function startServer(): string {",
        '  return stateMod.createState({ id: "1", label: "one" });',
        "}"
      ].join("\n"),
      "apps/web/src/App.tsx": [
        'import type { Widget } from "@fx/shared";',
        'import { startServer } from "../../server/src/server.js";',
        "export const AppView = (_props: { item: Widget }) => startServer();"
      ].join("\n")
    }).map(([rel, content]) => writeFile(join(root, rel), content)));

    const scan = await scanRepositoryFiles(root, 1);
    expect(scan.readme).toContain("End-to-end architecture fixture");
    expect(scan.manifests.some((m) => m.relPath.toLowerCase().includes("readme"))).toBe(false);

    const graph = await scanCodeGraph(root);
    const typesNode = graph.nodes.find((n) => n.id === "packages/shared/src/types.ts");
    expect(typesNode?.symbols).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Widget", kind: "interface", signature: "{ id, label }" }),
      expect.objectContaining({ name: "formatWidget", kind: "function", signature: "(widget: Widget): string" })
    ]));

    const stateToShared = graph.edges.find(
      (e) => e.source === "apps/server/src/state.ts" && e.target === "packages/shared/src/index.ts"
    );
    expect(stateToShared?.symbols).toEqual(expect.arrayContaining(["formatWidget", "Widget"]));

    expect(graph.symbolEdges).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceFile: "apps/server/src/state.ts",
        sourceSymbol: "StateStore.render",
        targetFile: "packages/shared/src/types.ts",
        targetSymbol: "formatWidget",
        kind: "call"
      }),
      expect.objectContaining({
        sourceFile: "apps/server/src/state.ts",
        sourceSymbol: "StateStore.render",
        targetFile: "packages/shared/src/types.ts",
        targetSymbol: "Widget",
        kind: "type"
      }),
      expect.objectContaining({
        sourceFile: "apps/server/src/server.ts",
        sourceSymbol: "startServer",
        targetFile: "apps/server/src/state.ts",
        targetSymbol: "createState",
        kind: "call"
      })
    ]));

    const refs = findSymbolReferences(graph, "createState");
    expect(refs.definitions).toHaveLength(1);
    expect(refs.incoming).toEqual([
      expect.objectContaining({ sourceFile: "apps/server/src/server.ts", sourceSymbol: "startServer", kind: "call" })
    ]);
    expect(refs.outgoing.length).toBeGreaterThanOrEqual(1);

    expect(graph.blueprint).toBeDefined();
    expect(graph.blueprint?.overview).toContain("End-to-end architecture fixture");
    expect(graph.blueprint?.modules.find((m) => m.id === "packages/shared")).toMatchObject({
      layer: "shared",
      role: "Shared data contracts"
    });
    expect(graph.blueprint?.modules.find((m) => m.id === "apps/server")).toMatchObject({
      layer: "orchestration",
      role: "Server orchestration runtime"
    });
    expect(graph.blueprint?.modules.find((m) => m.id === "apps/web")).toMatchObject({
      layer: "ui"
    });
    expect(graph.blueprint?.layers.map((l) => l.id)).toEqual(
      expect.arrayContaining(["ui", "orchestration", "shared"])
    );
    expect(graph.blueprint?.moduleFlows.length).toBeGreaterThanOrEqual(2);
    expect(graph.blueprint?.coreHubs.length).toBeGreaterThanOrEqual(1);
  });
});
