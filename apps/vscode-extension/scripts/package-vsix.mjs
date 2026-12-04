import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const {
  private: _private, scripts: _scripts, dependencies: _dependencies, devDependencies: _devDependencies,
  ...manifest
} = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const archiveName = `${manifest.name}-${manifest.version}.vsix`;
const xml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
})[char]);

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="js" ContentType="application/javascript" />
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
  const files = ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/README.md", "extension/dist/extension.js"];
  const contents = [contentTypes, vsixManifest, JSON.stringify(manifest, null, 2) + "\n"];
  await Promise.all([
    ...contents.map((content, index) => writeFile(join(stage, files[index]), content, { mode: 0o644 })),
    copyFile(join(root, "README.md"), join(stage, "extension/README.md")),
    copyFile(join(root, "dist/extension.js"), join(stage, "extension/dist/extension.js"))
  ]);
  const timestamp = new Date("2000-01-01T00:00:00Z");
  await Promise.all(files.map(async (file) => {
    await chmod(join(stage, file), 0o644);
    await utimes(join(stage, file), timestamp, timestamp);
  }));
  execFileSync("/usr/bin/zip", ["-q", "-X", archiveName, ...files], {
    cwd: stage, env: { ...process.env, TZ: "UTC", ZIPOPT: "" }, stdio: "inherit"
  });
  await rename(join(stage, archiveName), join(root, archiveName));
  console.log(`Packaged ${archiveName}`);
} finally {
  await rm(stage, { force: true, recursive: true });
}
