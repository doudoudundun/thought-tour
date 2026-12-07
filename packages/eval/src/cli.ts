#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { formatEvalMarkdown, runOfflineEvalSuite } from "./runner.js";

function parseArg(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

const args = process.argv.slice(2);
const live = args.includes("--live");
const modelsArg = parseArg(args, "--models");
const models = modelsArg ? modelsArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
const judgeModel = parseArg(args, "--judge-model");
const repoRoot = resolve(parseArg(args, "--repo") ?? resolve(import.meta.dirname, "../../.."));
const outDir = resolve(parseArg(args, "--out") ?? joinPath(repoRoot, "benchmarks"));

function joinPath(a: string, b: string): string {
  return resolve(a, b);
}

const report = await runOfflineEvalSuite(repoRoot, { live, models, judgeModel });
const portableReport = { ...report, repoRoot: basename(repoRoot) || "." };
const markdown = formatEvalMarkdown(portableReport);

await mkdir(outDir, { recursive: true });
await writeFile(joinPath(outDir, "eval-report.json"), JSON.stringify(portableReport, null, 2) + "\n", "utf8");
await writeFile(joinPath(outDir, "EVAL_REPORT.md"), markdown + "\n", "utf8");

console.log(markdown);
console.log(`\nWrote benchmarks to ${outDir}`);
