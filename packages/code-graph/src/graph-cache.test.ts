import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCodeGraph } from "./analyzer.js";

const tempDirs: string[] = [];

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".cache-fixture-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("code-graph incremental persistent cache", () => {
  it("performs cold build, warm full-hit, mtime touch sha256 reuse, partial invalidation, and file removal cleanly", async () => {
    const root = await fixture();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "cache-fx", description: "Cache test" }));
    await writeFile(
      join(root, "src/store.ts"),
      "export interface Item { id: string }\nexport function loadItem(id: string): Item { return { id }; }\n"
    );
    await writeFile(
      join(root, "src/app.ts"),
      'import { loadItem } from "./store.js";\nexport const runApp = () => loadItem("1");\n'
    );
    await writeFile(join(root, "src/extra.ts"), "export const extraVal = 42;\n");

    const cold = await scanCodeGraph(root);
    expect(cold.cacheStats?.mode).toBe("cold");
    expect(cold.cacheStats?.reusedFiles).toBe(0);
    expect(cold.cacheStats?.reparsedFiles).toBe(3);

    const warmHit = await scanCodeGraph(root);
    expect(warmHit.cacheStats?.mode).toBe("warm-hit");
    expect(warmHit.cacheStats?.reusedFiles).toBe(3);
    expect(warmHit.cacheStats?.reparsedFiles).toBe(0);
    expect(warmHit.nodes).toEqual(cold.nodes);
    expect(warmHit.edges).toEqual(cold.edges);
    expect(warmHit.symbolEdges).toEqual(cold.symbolEdges);
    expect(warmHit.modules).toEqual(cold.modules);
    expect(warmHit.entryPoints).toEqual(cold.entryPoints);
    expect(warmHit.blueprint).toEqual(cold.blueprint);

    // Touch mtime without modifying content -> sha256 verification reuses AST metadata
    const future = new Date(Date.now() + 5000);
    await utimes(join(root, "src/store.ts"), future, future);
    const touched = await scanCodeGraph(root);
    expect(touched.cacheStats?.mode).toBe("warm-hit");
    expect(touched.cacheStats?.reusedFiles).toBe(3);
    expect(touched.cacheStats?.reparsedFiles).toBe(0);

    // Modify one file -> partial re-parse of only the changed file
    await writeFile(
      join(root, "src/extra.ts"),
      "export const extraVal = 99;\nexport function addedFn(): number { return extraVal; }\n"
    );
    const partial = await scanCodeGraph(root);
    expect(partial.cacheStats?.mode).toBe("warm-partial");
    expect(partial.cacheStats?.reusedFiles).toBe(2);
    expect(partial.cacheStats?.reparsedFiles).toBe(1);
    expect(partial.nodes.find((n) => n.id === "src/extra.ts")?.symbols.map((s) => s.name)).toContain(
      "addedFn"
    );

    // Remove one file -> removedFiles tracked cleanly
    await rm(join(root, "src/extra.ts"));
    const afterDelete = await scanCodeGraph(root);
    expect(afterDelete.cacheStats?.mode).toBe("warm-partial");
    expect(afterDelete.cacheStats?.removedFiles).toBe(1);
    expect(afterDelete.nodes.some((n) => n.id === "src/extra.ts")).toBe(false);
  });
});
