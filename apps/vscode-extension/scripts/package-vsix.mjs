import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Deterministic, cross-platform ZIP/OPC archive builder (no external `/usr/bin/zip` needed).
 * Guarantees POSIX `/` entry paths and fixed 2000-01-01 timestamps required for clean `.vsix` packages.
 */
function buildDeterministicZip(entries) {
  const dosTime = 0x0000;
  const dosDate = ((2000 - 1980) << 9) | (1 << 5) | 1; // 2000-01-01
  const utf8Flag = 0x0800;
  const unixFileAttrs = (0o100644 << 16) >>> 0;

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const normalizedName = name.replace(/\\/g, "/");
    const nameBuf = Buffer.from(normalizedName, "utf8");
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len
    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (UNIX, 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(unixFileAttrs, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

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
const optionalFiles = [
  { src: join(root, "CHANGELOG.md"), stageRel: "extension/CHANGELOG.md", assetType: "Microsoft.VisualStudio.Services.Content.Changelog" },
  { src: join(root, "LICENSE"), stageRel: "extension/LICENSE", assetType: "Microsoft.VisualStudio.Services.Content.License" },
  { src: join(root, "media/icon.png"), stageRel: "extension/media/icon.png", assetType: "Microsoft.VisualStudio.Services.Icons.Default", isIcon: true }
];
const includedOptional = [];
for (const entry of optionalFiles) {
  if ((await stat(entry.src).catch(() => undefined))?.isFile()) {
    includedOptional.push(entry);
  }
}

const allStagedPaths = [
  "[Content_Types].xml",
  "extension.vsixmanifest",
  "extension/package.json",
  "extension/README.md",
  ...includedOptional.map((item) => item.stageRel),
  ...distEntries.map((item) => item.stageRel)
].sort();

const extensions = new Set(["vsixmanifest", "json", "md", "js"]);
const extensionlessPaths = [];
for (const relPath of allStagedPaths) {
  const ext = extname(relPath).replace(/^\./, "").toLowerCase();
  if (ext && ext !== "xml") extensions.add(ext);
  else if (!ext) extensionlessPaths.push(relPath);
}

const typeLines = [
  ...[...extensions]
    .sort()
    .map((ext) => `  <Default Extension="${xml(ext)}" ContentType="${xml(CONTENT_TYPES[ext] ?? "application/octet-stream")}" />`),
  ...extensionlessPaths.map((relPath) => `  <Override PartName="/${xml(relPath)}" ContentType="text/plain" />`)
].join("\n");

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${typeLines}
</Types>
`;

const iconEntry = includedOptional.find((item) => item.isIcon);
const extraAssetLines = includedOptional
  .map((item) => `    <Asset Type="${xml(item.assetType)}" Path="${xml(item.stageRel)}" Addressable="true" />`)
  .join("\n");
const extraMetadataLines = [
  iconEntry ? `    <Icon>${xml(iconEntry.stageRel)}</Icon>` : "",
  includedOptional.some((item) => item.stageRel === "extension/LICENSE")
    ? `    <License>extension/LICENSE</License>`
    : "",
  Array.isArray(manifest.keywords) && manifest.keywords.length > 0
    ? `    <Tags>${xml(manifest.keywords.join(","))}</Tags>`
    : ""
].filter(Boolean).join("\n");

const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(manifest.name)}" Version="${xml(manifest.version)}" Publisher="${xml(manifest.publisher)}" />
    <DisplayName>${xml(manifest.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(manifest.description)}</Description>
    <Categories>${xml(manifest.categories.join(","))}</Categories>
${extraMetadataLines}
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
${extraAssetLines}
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
    copyFile(join(root, "README.md"), join(stage, "extension/README.md")),
    ...includedOptional.map(async ({ src, stageRel }) => {
      const dst = join(stage, stageRel);
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
    })
  ]);

  await Promise.all(
    distEntries.map(async ({ src, stageRel }) => {
      const dst = join(stage, stageRel);
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
    })
  );

  const zipEntries = await Promise.all(
    allStagedPaths.map(async (relPath) => ({
      name: relPath,
      data: await readFile(join(stage, relPath))
    }))
  );

  const zipBuffer = buildDeterministicZip(zipEntries);
  const stagedArchive = join(stage, archiveName);
  await writeFile(stagedArchive, zipBuffer);
  const finalPath = join(root, archiveName);
  await rename(stagedArchive, finalPath);
  const vsixStat = await stat(finalPath);
  console.log(`Packaged ${archiveName} (${allStagedPaths.length} files, ${(vsixStat.size / 1024 / 1024).toFixed(2)} MiB)`);
} finally {
  await rm(stage, { force: true, recursive: true });
}
