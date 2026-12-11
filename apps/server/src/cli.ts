#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { parseCli, USAGE, type CliOptions } from "./cli-options.js";
import { startServer } from "./server.js";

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
  const input = process.env.THOUGHT_TOUR_EXIT_ON_STDIN_EOF === "1"
    ? createInterface({ input: process.stdin, crlfDelay: Infinity })
    : undefined;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    input?.close();
    if (input) process.stdin.destroy();
    try {
      await service.close();
    } catch {
      process.exitCode = 1;
    }
  };
  input?.on("line", (line) => { if (line.trim() === "shutdown") stop(); });
  input?.once("close", stop);
  if (input) process.stdin.once("close", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void main().catch((error) => {
  console.error((error as NodeJS.ErrnoException).code === "EADDRINUSE"
    ? "The requested port is already in use." : "ThoughtTour could not start.");
  process.exitCode = 1;
});
