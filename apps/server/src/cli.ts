#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { startServer } from "./server.js";

const USAGE = "Usage: thought-tour [open] [repoPath] [--port 4318] [--no-browser] [--no-scan] [--web-dist <dir>] [--skills-dir <dir>]";

interface CliOptions {
  repoRoot?: string;
  port: number;
  browser: boolean;
  webDist?: string;
  skillsDir?: string;
}

function readFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = args[index];
  if (arg === flag) {
    const value = args[index + 1];
    if (!value) throw new Error(`Missing value for ${flag}`);
    return { value, nextIndex: index + 1 };
  }
  const value = arg.slice(flag.length + 1);
  if (!value) throw new Error(`Missing value for ${flag}`);
  return { value, nextIndex: index };
}

function parseCli(args: string[]): CliOptions {
  if (args[0] === "open") args = args.slice(1);
  let repoPath = "";
  let port = 4318;
  let browser = true;
  let noScan = false;
  let webDist: string | undefined;
  let skillsDir: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--no-browser") browser = false;
    else if (arg === "--no-scan") noScan = true;
    else if (arg === "--port" || arg.startsWith("--port=")) {
      const { value, nextIndex } = readFlagValue(args, index, "--port");
      index = nextIndex;
      if (!/^\d+$/.test(value) || Number(value) > 65_535) throw new Error("Invalid --port value");
      port = Number(value);
    } else if (arg === "--web-dist" || arg.startsWith("--web-dist=")) {
      const { value, nextIndex } = readFlagValue(args, index, "--web-dist");
      index = nextIndex;
      webDist = resolve(value);
    } else if (arg === "--skills-dir" || arg.startsWith("--skills-dir=")) {
      const { value, nextIndex } = readFlagValue(args, index, "--skills-dir");
      index = nextIndex;
      skillsDir = resolve(value);
    } else if (arg.startsWith("-") || repoPath) throw new Error("Unexpected argument");
    else repoPath = arg;
  }
  return {
    repoRoot: noScan ? undefined : resolve(repoPath || "."),
    port,
    browser,
    webDist,
    skillsDir
  };
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : ["xdg-open", url];
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return;
  }
  let options: CliOptions;
  try { options = parseCli(args); }
  catch {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const service = await startServer(options);
  console.log("ThoughtTour is running at " + service.url);
  if (options.browser) openBrowser(service.url);
  const stop = () => void service.close().catch(() => { process.exitCode = 1; });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void main().catch((error) => {
  console.error((error as NodeJS.ErrnoException).code === "EADDRINUSE"
    ? "The requested port is already in use." : "ThoughtTour could not start.");
  process.exitCode = 1;
});
