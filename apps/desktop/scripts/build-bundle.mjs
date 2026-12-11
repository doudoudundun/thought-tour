import { chmod, copyFile, cp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ensureTauriIcons } from "./generate-icons.mjs";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const resourcesDir = join(desktopRoot, "src-tauri", "resources");
const serverOut = join(resourcesDir, "server", "cli.cjs");
const webSrc = join(repoRoot, "apps/web/dist");
const webDst = join(resourcesDir, "web");
const skillsSrc = join(repoRoot, "skills");
const skillsDst = join(resourcesDir, "skills");
const runtimeDir = join(resourcesDir, "runtime");
const windowsLoaderDir = join(resourcesDir, "windows-loader");
const splashDst = join(desktopRoot, "dist-splash", "index.html");

if (process.argv.includes("--stage-windows-loader")) {
  const target = process.env.TAURI_ENV_TARGET_TRIPLE ?? "";
  // Tauri bundles the loader for -gnu; -gnullvm also links it dynamically.
  if (target.endsWith("-gnullvm")) {
    const profile = process.env.TAURI_ENV_DEBUG === "true" ? "debug" : "release";
    const targetDir = resolve(desktopRoot, "src-tauri", process.env.CARGO_TARGET_DIR ?? "target");
    const loaderName = "WebView2Loader.dll";
    const candidates = [join(targetDir, target, profile, loaderName), join(targetDir, profile, loaderName)];
    const files = await Promise.all(candidates.map((path) => stat(path).catch(() => undefined)));
    const loader = candidates[files.findIndex((info) => info?.isFile())];
    if (!loader) throw new Error("Cargo did not stage WebView2Loader.dll for " + target);
    await mkdir(windowsLoaderDir, { recursive: true });
    await copyFile(loader, join(windowsLoaderDir, loaderName));
  }
  process.exit(0);
}

const bundleNode =
  process.argv.includes("--bundle-node") || process.env.THOUGHT_TOUR_BUNDLE_NODE === "1";

async function countFiles(dir) {
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) count += await countFiles(full);
    else if (entry.isFile()) count += 1;
  }
  return count;
}

const webIndex = join(webSrc, "index.html");
if (!(await stat(webIndex).catch(() => undefined))?.isFile()) {
  throw new Error(
    `Missing built web bundle at ${webIndex}. Run "pnpm --filter @thought-tour/web build" first.`
  );
}

const requiredIcons = [
  "src-tauri/icons/32x32.png",
  "src-tauri/icons/128x128.png",
  "src-tauri/icons/128x128@2x.png",
  "src-tauri/icons/icon.ico",
  "src-tauri/icons/icon.icns"
];
const missingIcon = (
  await Promise.all(requiredIcons.map((rel) => stat(join(desktopRoot, rel)).catch(() => undefined)))
).some((info) => !info?.isFile());
if (missingIcon) {
  await ensureTauriIcons(desktopRoot);
}

await rm(resourcesDir, { recursive: true, force: true });
await mkdir(join(resourcesDir, "server"), { recursive: true });
await mkdir(runtimeDir, { recursive: true });
await mkdir(windowsLoaderDir, { recursive: true });
await mkdir(join(desktopRoot, "dist-splash"), { recursive: true });

const splashHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ThoughtTour</title>
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      display: grid;
      place-items: center;
      background: transparent;
      color: #8adac3;
      font: 500 14px/1.6 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
    }
    .splash-pill {
      padding: 12px 22px;
      border-radius: 999px;
      background: rgba(20, 28, 34, 0.56);
      border: 1px solid rgba(255, 255, 255, 0.18);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.22);
      backdrop-filter: blur(24px) saturate(180%);
      -webkit-backdrop-filter: blur(24px) saturate(180%);
    }
    @media (prefers-color-scheme: light) {
      html, body { color: #0f5f4f; }
      .splash-pill {
        background: rgba(255, 255, 255, 0.68);
        border-color: rgba(255, 255, 255, 0.85);
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.96);
      }
    }
  </style>
</head>
<body>
  <div class="splash-pill">正在启动 ThoughtTour 本地工作台…</div>
</body>
</html>
`;

const tasks = [
  build({
    entryPoints: [join(repoRoot, "apps/server/src/cli.ts")],
    bundle: true,
    minify: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["bufferutil", "utf-8-validate"],
    outfile: serverOut
  }),
  cp(webSrc, webDst, {
    recursive: true,
    filter: (src) => basename(src) !== ".DS_Store"
  }),
  cp(skillsSrc, skillsDst, {
    recursive: true,
    filter: (src) => basename(src) !== ".DS_Store"
  }),
  writeFile(splashDst, splashHtml, "utf8")
];

if (bundleNode) {
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  const nodeDest = join(runtimeDir, nodeName);
  tasks.push(copyFile(process.execPath, nodeDest).then(async () => {
    if ((await stat(nodeDest)).size !== (await stat(process.execPath)).size) {
      throw new Error("Bundled Node runtime is incomplete");
    }
    if (process.platform !== "win32") {
      await chmod(nodeDest, 0o755);
    }
  }));
} else {
  tasks.push(writeFile(join(runtimeDir, "README.txt"), "Uses a Node.js runtime installed on this system.\n"));
}

await Promise.all(tasks);

const [srvStat, webFiles, skillFiles] = await Promise.all([
  stat(serverOut),
  countFiles(webDst),
  countFiles(skillsDst)
]);

console.log(
  `Bundled Tauri resources: server (${(srvStat.size / 1024 / 1024).toFixed(2)} MiB minified), ` +
    `web (${webFiles} files), skills (${skillFiles} files)` +
    (bundleNode ? `, bundled Node runtime` : "")
);
