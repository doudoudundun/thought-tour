#!/usr/bin/env node
import { resolve } from "node:path";
import { startMcpStdioServer } from "./protocol.js";

function parseRepoArg(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--repo" || arg === "-r") && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
    if (arg.startsWith("--repo=")) {
      return resolve(arg.slice("--repo=".length));
    }
  }
  return resolve(process.cwd());
}

const repoRoot = parseRepoArg(process.argv.slice(2));
const server = startMcpStdioServer({ repoRoot });
await server.done;
