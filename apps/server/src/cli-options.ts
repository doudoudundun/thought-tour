import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const USAGE =
  "Usage: thought-tour [open] [repoPath] [--port 4318] [--home <dir>] [--dev] [--no-browser] [--no-scan] [--web-dist <dir>] [--skills-dir <dir>]";

export interface CliOptions {
  repoRoot?: string;
  port: number;
  browser: boolean;
  webDist?: string;
  skillsDir?: string;
  configPath?: string;
  allowedOrigins?: string[];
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

export function parseCli(args: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  if (args[0] === "open") args = args.slice(1);
  let repoPath = "";
  let explicitPort: number | undefined;
  let explicitHome: string | undefined;
  let devFlag = false;
  let browser = true;
  let noScan = false;
  let webDist: string | undefined;
  let skillsDir: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--no-browser") browser = false;
    else if (arg === "--no-scan") noScan = true;
    else if (arg === "--dev") devFlag = true;
    else if (arg === "--port" || arg.startsWith("--port=")) {
      const { value, nextIndex } = readFlagValue(args, index, "--port");
      index = nextIndex;
      if (!/^\d+$/.test(value) || Number(value) > 65_535) throw new Error("Invalid --port value");
      explicitPort = Number(value);
    } else if (arg === "--home" || arg.startsWith("--home=")) {
      const { value, nextIndex } = readFlagValue(args, index, "--home");
      index = nextIndex;
      explicitHome = resolve(value);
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

  const devMode = devFlag || env.THOUGHT_TOUR_DEV === "1" || env.THOUGHT_TOUR_DEV === "true";

  let port: number;
  if (explicitPort !== undefined) {
    port = explicitPort;
  } else {
    const envPort = env.THOUGHT_TOUR_PORT?.trim();
    if (envPort) {
      if (!/^\d+$/.test(envPort) || Number(envPort) > 65_535) {
        throw new Error("Invalid THOUGHT_TOUR_PORT value");
      }
      port = Number(envPort);
    } else {
      port = devMode ? 4319 : 4318;
    }
  }

  const envHome = env.THOUGHT_TOUR_HOME?.trim();
  const resolvedHome =
    explicitHome ?? (envHome ? resolve(envHome) : devMode ? join(homedir(), ".thought-tour-dev") : undefined);
  const webPort = Number(env.THOUGHT_TOUR_WEB_PORT || 5173);
  const allowedOrigins = devMode && Number.isInteger(webPort) && webPort > 0 && webPort <= 65535
    ? ["127.0.0.1", "localhost", "[::1]"].map((host) => new URL("http://" + host + ":" + webPort).origin)
    : undefined;

  return {
    repoRoot: noScan ? undefined : resolve(repoPath || "."),
    port,
    browser,
    webDist,
    skillsDir,
    ...(allowedOrigins ? { allowedOrigins } : {}),
    ...(resolvedHome ? { configPath: join(resolvedHome, "config.json") } : {})
  };
}
