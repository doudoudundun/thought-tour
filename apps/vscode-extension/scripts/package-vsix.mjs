import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const {
  private: _private,
  scripts: _scripts,
  dependencies: _dependencies,
  devDependencies: _devDependencies,
  ...manifest
} = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const archiveName = `${manifest.name}-${manifest.version}.vsix`;
const xml = (value) =>
  String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;"
  })[char]);

const CONTENT_TYPES = {
  vsixmanifest: "text/xml",
  json: "application/json",
  md: "text/markdown",
  js: "application/javascript",
  cjs: "application/javascript",
  mjs: "application/javascript",
  html: "text/html",
  css: "text/css",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
  txt: "text/plain"
};

for (const required of ["dist/extension.js", "dist/server/cli.cjs", "dist/web/index.html"]) {
  const full = join(root, required);
  if (!(await stat(full).catch(() => undefined))?.isFile()) {
    throw new Error(`Missing required bundle artifact: ${required}. Run build first.`);
  }
}

async function collectFiles(dir, prefix = "") {
  const results = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.name.endsWith(".map")) continue;
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(full, rel)));
    } else if (entry.isFile()) {
      results.push({ src: full, stageRel: posix.join("extension/dist", rel) });
    }
  }
  return results;
}

const distEntries = await collectFiles(join(root, "dist"));
const allStagedPaths = [
  "[Content_Types].xml",
  "extension.vsixmanifest",
  "extension/package.json",
  "extension/README.md",
  ...distEntries.map((item) => item.stageRel)
].sort();

const extensions = new Set(["vsixmanifest", "json", "md", "js"]);
for (const relPath of allStagedPaths) {
  const ext = extname(relPath).replace(/^\./, "").toLowerCase();
  if (ext && ext !== "xml") extensions.add(ext);
}

const typeLines = [...extensions]
  .sort()
  .map((ext) => `  <Default Extension="${xml(ext)}" ContentType="${xml(CONTENT_TYPES[ext] ?? "application/octet-stream")}" />`)
  .join("\n");

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${typeLines}
</Types>
`;

const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(manifest.name)}" Version="${xml(manifest.version)}" Publisher="${xml(manifest.publisher)}" />
    <DisplayName>${xml(manifest.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(manifest.description)}</Description>
    <Categories>${xml(manifest.categories.join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(manifest.engines.vscode)}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
`;

const stage = await mkdtemp(join(root, ".vsix-"));
try {
  await mkdir(join(stage, "extension/dist"), { recursive: true });
  await Promise.all([
    writeFile(join(stage, "[Content_Types].xml"), contentTypes, { mode: 0o644 }),
    writeFile(join(stage, "extension.vsixmanifest"), vsixManifest, { mode: 0o644 }),
    writeFile(join(stage, "extension/package.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o644 }),
    copyFile(join(root, "README.md"), join(stage, "extension/README.md"))
  ]);

  await Promise.all(
    distEntries.map(async ({ src, stageRel }) => {
      const dst = join(stage, stageRel);
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
    })
  );

  const timestamp = new Date("2000-01-01T00:00:00Z");
  await Promise.all(
    allStagedPaths.map(async (relPath) => {
      const target = join(stage, relPath);
      await chmod(target, 0o644);
      await utimes(target, timestamp, timestamp);
    })
  );

  execFileSync("/usr/bin/zip", ["-q", "-X", archiveName, ...allStagedPaths], {
    cwd: stage,
    env: { ...process.env, TZ: "UTC", ZIPOPT: "" },
    stdio: "inherit"
  });
  const finalPath = join(root, archiveName);
  await rename(join(stage, archiveName), finalPath);
  const vsixStat = await stat(finalPath);
  console.log(`Packaged ${archiveName} (${allStagedPaths.length} files, ${(vsixStat.size / 1024 / 1024).toFixed(2)} MiB)`);
} finally {
  await rm(stage, { force: true, recursive: true });
}
