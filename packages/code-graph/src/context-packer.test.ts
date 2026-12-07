import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCodeGraph } from "./analyzer.js";
import { estimateTokens, packGraphContext } from "./context-packer.js";

const tempDirs: string[] = [];

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".packer-fixture-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("code-graph PPR context packer", () => {
  it("propagates PPR mass along import and symbol call edges to 1-hop neighbors", async () => {
    const root = await fixture();
    await mkdir(join(root, "src/core"), { recursive: true });
    await mkdir(join(root, "src/util"), { recursive: true });

    await writeFile(
      join(root, "src/core/ledger.ts"),
      [
        "export interface LedgerRecord { amount: number }",
        "export function reconcileBalance(records: LedgerRecord[]): number {",
        "  return records.reduce((acc, r) => acc + r.amount, 0);",
        "}"
      ].join("\n")
    );
    await writeFile(
      join(root, "src/core/checkout.ts"),
      [
        'import { reconcileBalance, type LedgerRecord } from "./ledger.js";',
        "export function finalizeCheckout(items: LedgerRecord[]): number {",
        "  return reconcileBalance(items);",
        "}"
      ].join("\n")
    );
    await writeFile(
      join(root, "src/util/noise.ts"),
      [
        "export function formatBanner(title: string): string {",
        "  return `[${title}]`;",
        "}",
        "export function stripColor(text: string): string {",
        "  return text;",
        "}"
      ].join("\n")
    );

    const graph = await scanCodeGraph(root);
    const packed = packGraphContext(graph, {
      query: "finalizeCheckout",
      budgetTokens: 900,
      maxFiles: 3
    });

    expect(packed.seedFiles).toContain("src/core/checkout.ts");
    const packedPaths = packed.files.map((f) => f.file);
    expect(packedPaths[0]).toBe("src/core/checkout.ts");
    expect(packedPaths).toContain("src/core/ledger.ts");
    const ledgerScore = packed.files.find((f) => f.file === "src/core/ledger.ts")?.score ?? 0;
    const noiseScore = packed.files.find((f) => f.file === "src/util/noise.ts")?.score ?? 0;
    expect(ledgerScore).toBeGreaterThan(noiseScore);
  });

  it("enforces token budget strictly and falls back gracefully on empty lexical match", async () => {
    const root = await fixture();
    await mkdir(join(root, "src"), { recursive: true });
    const manyFuncs = Array.from({ length: 30 }, (_, i) => `export function helperFn${i}(x: number) { return x + ${i}; }`).join("\n");
    await writeFile(join(root, "src/big.ts"), manyFuncs);
    await writeFile(join(root, "src/entry.ts"), 'import { helperFn0 } from "./big.js"; export const boot = () => helperFn0(1);');

    const graph = await scanCodeGraph(root);
    const tight = packGraphContext(graph, {
      query: "nonexistent_term_xyz",
      budgetTokens: 180,
      maxFiles: 5
    });

    expect(tight.usedTokens).toBeLessThanOrEqual(180);
    expect(tight.files.length).toBeGreaterThan(0);
    expect(tight.rendered).toContain("RepoMap Context");
    expect(estimateTokens("hello world")).toBeGreaterThan(0);
  });

  it("damps high-inDegree type hubs and barrel files while routing across export * from re-exports", async () => {
    const root = await fixture();
    await mkdir(join(root, "src/shared"), { recursive: true });
    await mkdir(join(root, "src/core"), { recursive: true });

    const manyTypes = Array.from(
      { length: 12 },
      (_, i) => `export interface ContractItem${i} { id: string; dispatchToken: string; }`
    ).join("\n");
    await writeFile(join(root, "src/shared/types.ts"), manyTypes);
    await writeFile(
      join(root, "src/shared/index.ts"),
      'export * from "./types.js";\nexport * as meta from "./meta.js";\n'
    );
    await writeFile(join(root, "src/shared/meta.ts"), "export const schemaVersion = 1;\n");

    // 10 unrelated consumers importing the shared barrel so types.ts & index.ts become super-hubs
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        writeFile(
          join(root, `src/core/consumer${idx}.ts`),
          `import type { ContractItem0 } from "../shared/index.js";\nexport const c${idx} = (x: ContractItem0) => x.id;\n`
        )
      )
    );

    await writeFile(
      join(root, "src/core/ledger.ts"),
      [
        'import { meta, type ContractItem0 } from "../shared/index.js";',
        "export function settleDispatchLedger(item: ContractItem0): string {",
        "  return `${meta.schemaVersion}:${item.dispatchToken}`;",
        "}"
      ].join("\n")
    );
    await writeFile(
      join(root, "src/core/checkout.ts"),
      [
        'import { settleDispatchLedger } from "./ledger.js";',
        'import type { ContractItem0 } from "../shared/index.js";',
        "export function executeDispatch(item: ContractItem0): string {",
        "  return settleDispatchLedger(item);",
        "}"
      ].join("\n")
    );

    const graph = await scanCodeGraph(root, { cache: false });
    const barrelEdge = graph.edges.find(
      (e) => e.source === "src/shared/index.ts" && e.target === "src/shared/meta.ts"
    );
    expect(barrelEdge?.kind).toBe("export");
    expect(barrelEdge?.symbols).toBeUndefined();

    const damped = packGraphContext(graph, {
      query: "How executeDispatch routes ContractItem0 dispatchToken to settleDispatchLedger",
      focusFiles: ["src/core/checkout.ts"],
      budgetTokens: 1600,
      maxFiles: 6,
      hubDamping: true
    });
    const rankedDamped = damped.files.map((f) => f.file);
    expect(rankedDamped[0]).toBe("src/core/checkout.ts");
    expect(rankedDamped.indexOf("src/core/ledger.ts")).toBeGreaterThan(-1);
    expect(rankedDamped.indexOf("src/core/ledger.ts")).toBeLessThan(
      rankedDamped.includes("src/shared/types.ts") ? rankedDamped.indexOf("src/shared/types.ts") : 999
    );

    const naive = packGraphContext(graph, {
      query: "How executeDispatch routes ContractItem0 dispatchToken to settleDispatchLedger",
      focusFiles: ["src/core/checkout.ts"],
      budgetTokens: 1600,
      maxFiles: 6,
      hubDamping: false
    });
    const dampedTop2 = new Set(rankedDamped.slice(0, 2));
    const naiveTypesRank = naive.files.findIndex((f) => f.file === "src/shared/types.ts");
    const dampedTypesRank = damped.files.findIndex((f) => f.file === "src/shared/types.ts");
    expect(dampedTop2.has("src/core/checkout.ts")).toBe(true);
    expect(dampedTop2.has("src/core/ledger.ts")).toBe(true);
    if (naiveTypesRank >= 0 && dampedTypesRank >= 0) {
      expect(dampedTypesRank).toBeGreaterThan(naiveTypesRank);
    }
  });
});
