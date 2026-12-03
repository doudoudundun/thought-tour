#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { startServer } from "./server.js";

function parseCli(args: string[]): { repoRoot: string; port: number; browser: boolean } {
  if (args[0] === "open") args = args.slice(1);
  let repoPath = "";
  let port = 4318;
  let browser = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--no-browser") browser = false;
    else if (arg === "--port" || arg.startsWith("--port=")) {
      const value = arg === "--port" ? args[++index] : arg.slice("--port=".length);
      if (!value || !/^\d+$/.test(value) || Number(value) > 65_535) throw new Error("Invalid --port value");
      port = Number(value);
    } else if (arg.startsWith("-") || repoPath) throw new Error("Unexpected argument");
    else repoPath = arg;
  }
  return { repoRoot: resolve(repoPath || "."), port, browser };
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
    console.log("Usage: thought-tour [open] [repoPath] [--port 4318] [--no-browser]");
    return;
  }
  let options;
  try { options = parseCli(args); }
  catch {
    console.error("Usage: thought-tour [open] [repoPath] [--port 4318] [--no-browser]");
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
