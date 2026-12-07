import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const extRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const distDir = join(extRoot, "dist");
const serverOut = join(distDir, "server/cli.cjs");
const extensionOut = join(distDir, "extension.js");
const webSrc = join(repoRoot, "apps/web/dist");
const webDst = join(distDir, "web");
const skillsSrc = join(repoRoot, "skills");
const skillsDst = join(distDir, "skills");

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
  throw new Error(`Missing built web bundle at ${webIndex}. Run "pnpm --filter @thought-tour/web build" first.`);
}

await Promise.all([
  rm(join(distDir, "server"), { recursive: true, force: true }),
  rm(webDst, { recursive: true, force: true }),
  rm(skillsDst, { recursive: true, force: true })
]);
await mkdir(join(distDir, "server"), { recursive: true });

await Promise.all([
  build({
    entryPoints: [join(extRoot, "src/extension.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["vscode"],
    outfile: extensionOut
  }),
  build({
    entryPoints: [join(repoRoot, "apps/server/src/cli.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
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
  })
]);

const [extStat, srvStat, webFiles, skillFiles] = await Promise.all([
  stat(extensionOut),
  stat(serverOut),
  countFiles(webDst),
  countFiles(skillsDst)
]);

console.log(
  `Bundled extension (${(extStat.size / 1024).toFixed(1)} KiB), ` +
    `server (${(srvStat.size / 1024 / 1024).toFixed(2)} MiB), ` +
    `web (${webFiles} files), skills (${skillFiles} files)`
);
