import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TourSession } from "@thought-tour/shared";
import { scanCodeGraph } from "./analyzer.js";
import { hashContentSha256 } from "./graph-cache.js";
import {
  deleteRepoMemoryEntry,
  distillMemoriesFromSession,
  formatRepoMemoriesForPrompt,
  loadRepoMemory,
  recallRepoMemories,
  upsertRepoMemories
} from "./repo-memory.js";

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

async function makeFixtureRepo() {
  const root = await mkdtemp(join(import.meta.dirname, ".repo-memory-fx-"));
  tempDirs.push(root);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "mem-fx" }));

  const coreSrc = [
    "export interface VaultConfig { strict: boolean }",
    "export function redactSecret(input: string): string {",
    "  return input.replace(/sk-[a-z0-9]+/gi, '[redacted]');",
    "}"
  ].join("\n");
  const hubSrc = [
    'import { redactSecret } from "./core.js";',
    "export function broadcastEvent(msg: string): string {",
    "  return redactSecret(msg);",
    "}"
  ].join("\n");
  const ephemSrc = "export const tempFlag = true;\n";

  await writeFile(join(root, "src/core.ts"), coreSrc);
  await writeFile(join(root, "src/hub.ts"), hubSrc);
  await writeFile(join(root, "src/temp.ts"), ephemSrc);
  await writeFile(join(root, "src/consumerA.ts"), 'import { redactSecret } from "./core.js"; export const a = () => redactSecret("x");\n');
  await writeFile(join(root, "src/consumerB.ts"), 'import { redactSecret } from "./core.js"; export const b = () => redactSecret("y");\n');

  const graph = await scanCodeGraph(root, { cache: false });
  return { root, coreSrc, hubSrc, ephemSrc, graph };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Cross-session hash-invalidated repo episodic memory", () => {
  it("persists, deduplicates with hitCount reinforcement, recalls relevant items, and invalidates stale hashes/deleted files", async () => {
    const { root, coreSrc, hubSrc, ephemSrc, graph } = await makeFixtureRepo();

    const first = await upsertRepoMemories(
      root,
      [
        {
          kind: "invariant",
          moduleId: "src",
          claim: "All outbound broadcasts must sanitize keys via redactSecret",
          anchors: [{ file: "src/core.ts", sha256: hashContentSha256(coreSrc), symbols: ["redactSecret"] }],
          confidence: 0.9,
          sourceSessionId: "sess-1"
        },
        {
          kind: "pitfall",
          moduleId: "src",
          claim: "Do not skip tempFlag cleanup during shutdown",
          anchors: [{ file: "src/temp.ts", sha256: hashContentSha256(ephemSrc), symbols: ["tempFlag"] }],
          confidence: 0.85,
          sourceSessionId: "sess-1"
        },
        {
          kind: "hub_role",
          moduleId: "src",
          claim: "broadcastEvent delegates sanitization to redactSecret",
          anchors: [{ file: "src/hub.ts", sha256: hashContentSha256(hubSrc), symbols: ["broadcastEvent"] }],
          confidence: 0.8,
          sourceSessionId: "sess-1"
        }
      ],
      { graph }
    );
    expect(first.added).toBe(3);
    expect(first.totalActive).toBe(3);

    // Repeat identical invariant -> deduplicates & increments hitCount
    const second = await upsertRepoMemories(
      root,
      [
        {
          kind: "invariant",
          moduleId: "src",
          claim: "All outbound broadcasts must sanitize keys via redactSecret",
          anchors: [{ file: "src/core.ts", sha256: hashContentSha256(coreSrc), symbols: ["redactSecret"] }],
          confidence: 0.95,
          sourceSessionId: "sess-2"
        }
      ],
      { graph }
    );
    expect(second.added).toBe(0);
    expect(second.updated).toBe(1);
    const inv = second.entries.find((e) => e.kind === "invariant")!;
    expect(inv.hitCount).toBe(2);
    expect(inv.confidence).toBe(0.95);

    // Focus ranking prioritizes src/hub.ts
    const recalled = await recallRepoMemories(root, {
      query: "broadcast sanitize",
      focusFiles: ["src/hub.ts"],
      graph
    });
    expect(recalled.stale).toHaveLength(0);
    expect(recalled.active).toHaveLength(3);
    expect(recalled.matched[0].anchors[0].file).toBe("src/hub.ts");
    expect(formatRepoMemoriesForPrompt(recalled.matched)).toContain("[hub_role]");

    // Mutate src/core.ts -> SHA-256 mismatch invalidates invariant
    await writeFile(join(root, "src/core.ts"), coreSrc + "\nexport const changed = 1;\n");
    // Delete src/temp.ts -> deletion invalidates pitfall
    await rm(join(root, "src/temp.ts"));

    const afterChanges = await recallRepoMemories(root, { graph });
    expect(afterChanges.active).toHaveLength(1);
    expect(afterChanges.active[0].anchors[0].file).toBe("src/hub.ts");
    expect(afterChanges.stale).toHaveLength(2);
    expect(afterChanges.stale.map((s) => s.reason).sort()).toEqual(["deleted", "modified"]);

    // Delete remaining entry cleanly
    const deleted = await deleteRepoMemoryEntry(root, afterChanges.active[0].id);
    expect(deleted).toBe(true);
    const remaining = await loadRepoMemory(root);
    expect(remaining.some((e) => e.id === afterChanges.active[0].id)).toBe(false);
  });

  it("detects missing AST symbols and distills grounded memories from a session while ignoring escaped symlinks", async () => {
    const { root, coreSrc, graph } = await makeFixtureRepo();

    // Inject entry referencing nonexistent AST symbol against matching content sha256
    const withGhostSym = await upsertRepoMemories(
      root,
      [
        {
          kind: "invariant",
          claim: "Uses renamedSymbol inside core.ts",
          anchors: [{ file: "src/core.ts", sha256: hashContentSha256(coreSrc), symbols: ["renamedSymbol"] }],
          confidence: 0.9
        }
      ],
      { graph }
    );
    expect(withGhostSym.totalActive).toBe(1);
    const validated = await recallRepoMemories(root, { graph });
    expect(validated.active).toHaveLength(0);
    expect(validated.stale).toHaveLength(1);
    expect(validated.stale[0].reason).toBe("missing_symbol");

    // Symlink escape must never be hashed/anchored
    const outsideFile = join(root, "..", "outside-secret.txt");
    tempDirs.push(outsideFile);
    await writeFile(outsideFile, "secret=123");
    await tryFileSymlink(outsideFile, join(root, "src/escape.ts"));

    const session: TourSession = {
      id: "sess-distill-1",
      title: "Distill test",
      task: "Audit redactSecret",
      sourceKind: "open-cot-api",
      repoRoot: root,
      status: "completed",
      steps: [
        {
          id: "st-0",
          index: 0,
          timestamp: "2026-12-06T12:00:00Z",
          phase: "read",
          actionKind: "read",
          toolSummary: "Read redactSecret",
          rawReasoning: "",
          targetFiles: ["src/core.ts"],
          primaryFile: "src/core.ts",
          focusRange: { startLine: 2, endLine: 4, symbolName: "redactSecret" },
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Check redaction",
            why: "Ensure token masking",
            whatFound: "Verified redactSecret in src/core.ts",
            pitfalls: ["Regex only matches sk- prefixes unless extended"],
            grounding: { status: "verified", score: 1, checkedClaims: 1, verifiedClaims: 1, repairAttempts: 0, issues: [] }
          }
        },
        {
          id: "st-1",
          index: 1,
          timestamp: "2026-12-06T12:00:01Z",
          phase: "read",
          actionKind: "read",
          toolSummary: "Flagged hallucinated step",
          rawReasoning: "",
          targetFiles: ["src/escape.ts"],
          primaryFile: "src/escape.ts",
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Bad step",
            why: "Bad",
            whatFound: "Phantom finding",
            pitfalls: ["Should never be stored because flagged + symlink"],
            grounding: { status: "flagged", score: 0.2, checkedClaims: 1, verifiedClaims: 0, repairAttempts: 1, issues: [] }
          }
        }
      ],
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-06T12:00:00Z",
      updatedAt: "2026-12-06T12:00:01Z",
      dossier: {
        source: "llm",
        status: "ready",
        skillId: "architecture-tour",
        generatedAt: "2026-12-06T12:00:02Z",
        stepCount: 2,
        goal: "Audit redactSecret",
        summary: "Core redaction hub verified",
        phases: [],
        pivots: [],
        keyFiles: [{ file: "src/core.ts", role: "Central secret redaction module" }],
        hypotheses: [
          {
            id: "h1",
            claim: "redactSecret handles sanitization across consumerA and hub",
            status: "confirmed",
            evidenceSteps: [0]
          }
        ]
      }
    };

    const distilled = await distillMemoriesFromSession(root, session, graph);
    expect(distilled.added).toBeGreaterThanOrEqual(3); // invariant + pitfall + hub_role
    expect(distilled.entries.some((e) => e.anchors.some((a) => a.file === "src/escape.ts"))).toBe(false);
    expect(distilled.entries.some((e) => e.kind === "invariant")).toBe(true);
    expect(distilled.entries.some((e) => e.kind === "pitfall")).toBe(true);
    expect(distilled.entries.some((e) => e.kind === "hub_role")).toBe(true);
  });
});
