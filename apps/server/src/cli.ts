#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { prepareCliStartupSession, runHeadlessExport, runHeadlessPrReview } from "./cli-commands.js";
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
  catch (error) {
    if (error instanceof Error && error.message) console.error(error.message);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (options.command === "export") {
    const exported = await runHeadlessExport(options);
    if (options.jsonOutput) {
      console.log(JSON.stringify(exported, null, 2));
    } else {
      const kb = (exported.bytes / 1024).toFixed(1);
      console.log(`Exported ThoughtTour interactive HTML -> ${exported.outputPath} (${exported.stepCount} steps, ${kb} KB)`);
    }
    return;
  }

  if (options.command === "pr-review") {
    const res = await runHeadlessPrReview(options);
    if (options.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log(
        `[Dry Run] PR #${res.pr.number}: ${res.payload.inlineCount} inline comments + ${res.payload.summaryCount} summary items ready.`
      );
    } else {
      console.log(
        `Created GitHub PENDING review on PR #${res.pr.number} (${res.payload.inlineCount} inline + ${res.payload.summaryCount} summary): ${res.reviewUrl || ""}`
      );
    }
    return;
  }

  const service = await startServer(options);
  try {
    const startup = await prepareCliStartupSession(service, options);
    if (startup) console.log(startup.summary);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Failed to initialize ThoughtTour session.");
    await service.close().catch(() => undefined);
    process.exitCode = 1;
    return;
  }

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
    ? "The requested port is already in use."
    : error instanceof Error && error.message
      ? error.message
      : "ThoughtTour could not start.");
  process.exitCode = 1;
});
