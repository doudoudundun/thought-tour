import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCodeGraph } from "./analyzer.js";
import { detectLanguage, readGradleIncludedModules, scanRepositoryFiles } from "./scanner.js";

const tempDirs: string[] = [];

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".jvm-fixture-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  );
});

describe("JVM, Kotlin/Java & Gradle multi-module support", () => {
  it("detects Kotlin and Java extensions accurately", () => {
    expect(detectLanguage("MainActivity.kt")).toBe("kotlin");
    expect(detectLanguage("build.gradle.kts")).toBe("kotlin");
    expect(detectLanguage("WidgetCore.java")).toBe("java");
  });

  it("ignores dot-directories and temp files, resolves JVM imports across Gradle modules, and classifies Android blueprint layers", async () => {
    const root = await fixture();

    await Promise.all(
      [
        "app/src/main/java/com/example/app",
        "widgetCompose/src/main/kotlin/com/example/compose",
        "widgetCore/src/main/java/com/example/core",
        "widgetThemes/src/main/kotlin/com/example/themes",
        "navBridge/src/main/kotlin/com/example/bridge",
        "privacyGuard/src/main/java/com/example/privacy",
        ".tmp/noise",
        ".claude/hooks",
        ".zcode/scripts",
        ".agents/tools",
        ".gradle/cache",
        "docs",
        "scripts"
      ].map((dir) => mkdir(join(root, dir), { recursive: true }))
    );

    await Promise.all(
      Object.entries({
        "settings.gradle": [
          "include ':app', ':widgetCompose', ':widgetCore'",
          "include 'widgetThemes', ':navBridge', 'privacyGuard'",
          "// include ':disabledModule'"
        ].join("\n"),
        "build.gradle": "// root build script\n",
        "widgetCompose/build.gradle.kts": "plugins { id(\"com.android.library\") }\n",
        ".tmp-check.cjs": "console.log('ignore me');\n",
        ".tmp/noise/junk.ts": "export const junk = true;\n",
        ".claude/hooks/hook.py": "def run(): pass\n",
        ".zcode/scripts/helper.py": "def apply_patch(): pass\n",
        ".agents/tools/exec.js": "module.exports = {};\n",
        ".gradle/daemon.log.ts": "export const x = 1;\n",
        "docs/guide.py": "def doc_helper(): pass\n",
        "scripts/publish.py": "def publish(): pass\n",
        "widgetCore/src/main/java/com/example/core/WidgetSpec.java": [
          "package com.example.core;",
          "",
          "public interface WidgetSpec {",
          "    String getId();",
          "}"
        ].join("\n"),
        "widgetCore/src/main/java/com/example/core/WidgetEngine.java": [
          "package com.example.core;",
          "",
          "public class WidgetEngine implements WidgetSpec {",
          "    public String getId() {",
          '        return "core-widget";',
          "    }",
          "}"
        ].join("\n"),
        "widgetThemes/src/main/kotlin/com/example/themes/ThemeTokens.kt": [
          "package com.example.themes",
          "",
          "data class ThemePalette(val primaryHex: String)",
          "",
          "object DefaultTokens {",
          '    fun darkPalette() = ThemePalette("#111827")',
          "}"
        ].join("\n"),
        "widgetCompose/src/main/kotlin/com/example/compose/WidgetCard.kt": [
          "package com.example.compose",
          "",
          "import com.example.core.WidgetEngine",
          "import com.example.themes.*",
          "",
          "@Composable",
          "fun WidgetCard(engine: WidgetEngine) {",
          "    val palette = DefaultTokens.darkPalette()",
          "    println(engine.getId() + palette.primaryHex)",
          "}"
        ].join("\n"),
        "widgetCompose/src/main/kotlin/com/example/compose/ExtraTileA.kt":
          "package com.example.compose\nclass ExtraTileA {}\n",
        "widgetCompose/src/main/kotlin/com/example/compose/ExtraTileB.kt":
          "package com.example.compose\nclass ExtraTileB {}\n",
        "widgetCompose/src/main/kotlin/com/example/compose/ExtraTileC.kt":
          "package com.example.compose\nclass ExtraTileC {}\n",
        "navBridge/src/main/kotlin/com/example/bridge/NavRouter.kt": [
          "package com.example.bridge",
          "",
          "import com.example.core.WidgetSpec",
          "",
          "class NavRouter(private val spec: WidgetSpec) {",
          "    fun route(): String {",
          "        return spec.getId()",
          "    }",
          "}"
        ].join("\n"),
        "privacyGuard/src/main/java/com/example/privacy/ConsentGuard.java": [
          "package com.example.privacy;",
          "",
          "public class ConsentGuard {",
          "    public boolean isAllowed() {",
          "        return true;",
          "    }",
          "}"
        ].join("\n"),
        "app/src/main/java/com/example/app/MainActivity.java": [
          "package com.example.app;",
          "",
          "import com.example.compose.WidgetCardKt;",
          "import com.example.core.WidgetEngine;",
          "import com.example.bridge.NavRouter;",
          "import com.example.privacy.ConsentGuard;",
          "",
          "public class MainActivity {",
          "    public void onCreate() {",
          "        WidgetEngine engine = new WidgetEngine();",
          "        new NavRouter(engine).route();",
          "        new ConsentGuard().isAllowed();",
          "    }",
          "}"
        ].join("\n")
      }).map(([rel, content]) => writeFile(join(root, rel), content))
    );

    const declaredModules = await readGradleIncludedModules(root);
    expect([...declaredModules].sort()).toEqual([
      "app",
      "navBridge",
      "privacyGuard",
      "widgetCompose",
      "widgetCore",
      "widgetThemes"
    ]);

    const graph = await scanCodeGraph(root, { cache: false });

    // No dot-dirs or .tmp files or gradle build scripts as graph nodes
    const nodeIds = graph.nodes.map((n) => n.id);
    expect(nodeIds.some((id) => id.startsWith("."))).toBe(false);
    expect(nodeIds.some((id) => id.includes(".gradle"))).toBe(false);
    expect(nodeIds).toContain("app/src/main/java/com/example/app/MainActivity.java");
    expect(nodeIds).toContain("widgetCompose/src/main/kotlin/com/example/compose/WidgetCard.kt");

    // Verify Java & Kotlin symbol extraction + line ranges
    const cardNode = graph.nodes.find(
      (n) => n.id === "widgetCompose/src/main/kotlin/com/example/compose/WidgetCard.kt"
    );
    expect(cardNode?.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "WidgetCard",
          kind: "function",
          startLine: 7,
          endLine: 10
        })
      ])
    );

    const activityNode = graph.nodes.find(
      (n) => n.id === "app/src/main/java/com/example/app/MainActivity.java"
    );
    expect(activityNode?.isEntryPoint).toBe(true);
    expect(activityNode?.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "MainActivity", kind: "class" }),
        expect.objectContaining({ name: "onCreate", kind: "method" })
      ])
    );

    // Cross-module JVM edges (including Kotlin wildcard import + FooKt file facade import)
    const edgeIds = new Set(graph.edges.map((e) => e.id));
    expect(
      edgeIds.has(
        "app/src/main/java/com/example/app/MainActivity.java->widgetCompose/src/main/kotlin/com/example/compose/WidgetCard.kt"
      )
    ).toBe(true);
    expect(
      edgeIds.has(
        "widgetCompose/src/main/kotlin/com/example/compose/WidgetCard.kt->widgetCore/src/main/java/com/example/core/WidgetEngine.java"
      )
    ).toBe(true);
    expect(
      edgeIds.has(
        "widgetCompose/src/main/kotlin/com/example/compose/WidgetCard.kt->widgetThemes/src/main/kotlin/com/example/themes/ThemeTokens.kt"
      )
    ).toBe(true);

    // Blueprint architecture layers classify Android/Gradle modules cleanly
    const byMod = new Map(graph.blueprint?.modules.map((m) => [m.id, m.layer]));
    expect(byMod.get("app")).toBe("entry");
    expect(byMod.get("widgetCompose")).toBe("ui");
    expect(byMod.get("navBridge")).toBe("orchestration");
    expect(byMod.get("widgetCore")).toBe("shared");
    expect(byMod.get("widgetThemes")).toBe("shared");
    expect(byMod.get("privacyGuard")).toBe("infra");

    // Balanced multi-module scan under tight budget covers every declared Gradle module before aux docs/scripts
    const bounded = await scanRepositoryFiles(root, 6);
    const boundedMods = new Set(bounded.files.map((f) => f.relPath.split("/")[0]));
    expect(bounded.files).toHaveLength(6);
    expect([...boundedMods].sort()).toEqual([
      "app",
      "navBridge",
      "privacyGuard",
      "widgetCompose",
      "widgetCore",
      "widgetThemes"
    ]);
  });
});
