import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const rawArg = process.argv[2]?.trim();

if (!rawArg) {
  console.error("Usage: pnpm version:sync <semver>   (e.g. pnpm version:sync 0.1.1)");
  process.exit(1);
}

const version = rawArg.replace(/^v/i, "");
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid semver version: "${rawArg}"`);
  process.exit(1);
}

const jsonTargets = [
  "package.json",
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/desktop/src-tauri/tauri.conf.json",
  "apps/vscode-extension/package.json"
];

for (const rel of jsonTargets) {
  const fullPath = join(repoRoot, rel);
  const raw = await readFile(fullPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const parsed = JSON.parse(raw);
  parsed.version = version;
  const serialized = `${JSON.stringify(parsed, null, 2)}${eol}`.replace(/\r?\n/g, eol);
  await writeFile(fullPath, serialized, "utf8");
  console.log(`Updated ${rel} -> ${version}`);
}

const cargoPath = join(repoRoot, "apps/desktop/src-tauri/Cargo.toml");
const cargoRaw = await readFile(cargoPath, "utf8");
const cargoUpdated = cargoRaw.replace(
  /^(\[package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
  `$1${version}$2`
);
if (cargoUpdated === cargoRaw && !cargoRaw.includes(`version = "${version}"`)) {
  console.error("Failed to update version in apps/desktop/src-tauri/Cargo.toml");
  process.exit(1);
}
await writeFile(cargoPath, cargoUpdated, "utf8");
console.log(`Updated apps/desktop/src-tauri/Cargo.toml -> ${version}`);

console.log(`\nVersion synced to ${version}. Next steps:`);
console.log(`  git add package.json apps/server/package.json apps/desktop/package.json apps/desktop/src-tauri/tauri.conf.json apps/desktop/src-tauri/Cargo.toml apps/vscode-extension/package.json`);
console.log(`  git commit -m "chore(release): bump version to v${version}"`);
console.log(`  git tag v${version}`);
console.log(`  git push origin main --tags`);
