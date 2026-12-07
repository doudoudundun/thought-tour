import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { AcpAgentPreset, AcpTransportKind } from "@thought-tour/shared";

interface AcpAgentSpec {
  id: string;
  name: string;
  vendor: string;
  description: string;
  command: string;
  commandAliases?: string[];
  args: string[];
  transport: AcpTransportKind;
  t3ProviderId?: string;
  supportsCot: boolean;
  cotNote?: string;
}

const ACP_AGENT_SPECS: readonly AcpAgentSpec[] = [
  {
    id: "dsh",
    name: "DSH ACP",
    vendor: "DeepSeek",
    description: "DeepSeek Harness 原生 ACP 进程（--profile acp），直出 reasoning 思维链与工具轨迹。",
    command: "dsh",
    args: ["--profile", "acp"],
    transport: "acp-stdio",
    t3ProviderId: "deepseek-harness",
    supportsCot: true,
    cotNote: "原生 ACP stdio + agent_thought_chunk 思维链"
  },
  {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    description: "Claude Code CLI 代理通道（stream-json 输出 thinking / tool_use），亦支持自定义 claude-agent-acp。",
    command: "claude",
    commandAliases: ["claude-agent-acp"],
    args: ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"],
    transport: "claude-stream-json",
    t3ProviderId: "claudeAgent",
    supportsCot: true,
    cotNote: "stream-json thinking + tool_use（若改用 claude-agent-acp 请切自定义命令）"
  },
  {
    id: "codex",
    name: "Codex CLI",
    vendor: "OpenAI",
    description: "OpenAI Codex CLI 非交互代理通道（exec --json），输出 reasoning 与命令/文件事件。",
    command: "codex",
    commandAliases: ["codex-acp"],
    args: ["exec", "--json"],
    transport: "codex-exec-jsonl",
    t3ProviderId: "codex",
    supportsCot: true,
    cotNote: "exec --json reasoning + 工具事件（可选只读 sandbox）"
  },
  {
    id: "antigravity",
    name: "Antigravity (agy)",
    vendor: "Google",
    description: "Google Antigravity CLI 原生 ACP 通道（agy acp）。",
    command: "agy",
    args: ["acp"],
    transport: "acp-stdio",
    t3ProviderId: "antigravity",
    supportsCot: true,
    cotNote: "原生 agy acp 通道（agent_thought_chunk + tool_call）"
  },
  {
    id: "cursor",
    name: "Cursor Agent",
    vendor: "Cursor",
    description: "Cursor Agent CLI ACP 通道（cursor-agent / agent acp）。",
    command: "cursor-agent",
    commandAliases: ["agent"],
    args: ["acp"],
    transport: "acp-stdio",
    t3ProviderId: "cursor",
    supportsCot: true,
    cotNote: "原生 ACP 通道（需可运行的 cursor-agent / agent 环境）"
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    vendor: "Tencent",
    description: "Tencent CodeBuddy CLI 原生 ACP 通道（--acp stdio）。",
    command: "codebuddy",
    commandAliases: ["cbc"],
    args: ["--acp"],
    transport: "acp-stdio",
    t3ProviderId: "codebuddy",
    supportsCot: true,
    cotNote: "原生 --acp stdio 通道"
  },
  {
    id: "kimi",
    name: "Kimi CLI",
    vendor: "Moonshot",
    description: "Moonshot Kimi Code CLI 原生 ACP 通道（kimi acp）。",
    command: "kimi",
    args: ["acp"],
    transport: "acp-stdio",
    t3ProviderId: "kimi",
    supportsCot: true,
    cotNote: "原生 kimi acp 通道"
  },
  {
    id: "opencode",
    name: "OpenCode",
    vendor: "OpenCode",
    description: "OpenCode CLI 原生 ACP 通道（opencode acp）。",
    command: "opencode",
    args: ["acp"],
    transport: "acp-stdio",
    t3ProviderId: "opencode",
    supportsCot: true,
    cotNote: "原生 opencode acp 通道"
  },
  {
    id: "zcode",
    name: "ZCode ACP",
    vendor: "ZCode",
    description: "T3 Provider: zcode（原生 zcode acp 或兼容 ACP 命令）。",
    command: "zcode",
    args: ["acp"],
    transport: "acp-stdio",
    t3ProviderId: "zcode",
    supportsCot: true,
    cotNote: "T3 Provider: zcode（若名称不同可在高级参数中修改）"
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    vendor: "Google",
    description: "Google Gemini CLI 实验性 ACP 通道（--experimental-acp）。",
    command: "gemini",
    args: ["--experimental-acp"],
    transport: "acp-stdio",
    supportsCot: true,
    cotNote: "Gemini CLI 实验性 ACP 通道"
  },
  {
    id: "kiro",
    name: "Kiro CLI",
    vendor: "AWS",
    description: "Kiro CLI ACP 通道（T3 Provider: kiro）。",
    command: "kiro-cli",
    commandAliases: ["kiro"],
    args: ["acp"],
    transport: "acp-stdio",
    t3ProviderId: "kiro",
    supportsCot: true,
    cotNote: "T3 Provider: kiro"
  },
  {
    id: "pi",
    name: "Pi Agent",
    vendor: "Pi",
    description: "Pi Agent ACP 通道（T3 Provider: pi）。",
    command: "pi",
    args: ["--acp"],
    transport: "acp-stdio",
    t3ProviderId: "pi",
    supportsCot: true,
    cotNote: "T3 Provider: pi"
  },
  {
    id: "custom",
    name: "自定义 ACP 命令",
    vendor: "Custom",
    description: "填入任意兼容 ACP (stdin/stdout JSON-RPC 2.0) 的可执行命令与启动参数。",
    command: "",
    args: [],
    transport: "acp-stdio",
    supportsCot: true,
    cotNote: "支持标准 ACP agent_thought_chunk / tool_call_update 事件"
  }
];

function presetFromSpec(
  spec: AcpAgentSpec,
  resolvedCommand?: string,
  available = false,
  matchedCommand?: string,
  argsOverride?: readonly string[],
  cotNoteOverride?: string
): AcpAgentPreset {
  const effectiveArgs = argsOverride !== undefined
    ? [...argsOverride]
    : matchedCommand === "claude-agent-acp"
      ? []
      : matchedCommand === "codex-acp"
        ? []
        : [...spec.args];
  const effectiveTransport: AcpTransportKind = matchedCommand === "claude-agent-acp" || matchedCommand === "codex-acp"
    ? "acp-stdio"
    : spec.transport;
  return {
    id: spec.id,
    name: spec.name,
    vendor: spec.vendor,
    description: spec.description,
    command: matchedCommand ?? spec.command,
    args: effectiveArgs,
    resolvedCommand,
    available,
    transport: effectiveTransport,
    t3ProviderId: spec.t3ProviderId,
    supportsCot: spec.supportsCot,
    cotNote: cotNoteOverride ?? spec.cotNote
  };
}

export function getAcpAgentSpec(id?: string): AcpAgentPreset | undefined {
  if (!id) return undefined;
  const spec = ACP_AGENT_SPECS.find((item) => item.id === id);
  return spec ? presetFromSpec(spec) : undefined;
}

export function resolveAcpPresetCommand(
  preset: Pick<AcpAgentPreset, "command" | "resolvedCommand"> | undefined,
  configuredCommand?: string
): string {
  const raw = configuredCommand?.trim() || preset?.command || "";
  if (!raw) return "";
  if (preset?.resolvedCommand && raw === preset.command) {
    return preset.resolvedCommand;
  }
  return raw;
}

async function isRunnableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      await access(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getPathEnvValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

export async function resolveCommandOnPath(command: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const win32 = process.platform === "win32";
  const windowsExts = [".exe", ".cmd", ".bat", ".com", ""];

  if (trimmed.includes("/") || trimmed.includes("\\") || (win32 && /^[a-zA-Z]:/.test(trimmed))) {
    const direct = resolve(trimmed);
    if (await isRunnableFile(direct)) return direct;
    if (win32 && !extname(direct)) {
      for (const ext of windowsExts.slice(0, -1)) {
        const candidate = `${direct}${ext}`;
        if (await isRunnableFile(candidate)) return candidate;
      }
    }
    return undefined;
  }

  const effectiveEnv = env ?? process.env;
  const rawPath = getPathEnvValue(effectiveEnv);
  const dirs = rawPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  if (win32) {
    const hasExt = Boolean(extname(trimmed));
    const candidates = hasExt ? [trimmed] : windowsExts.map((ext) => `${trimmed}${ext}`);
    for (const dir of dirs) {
      for (const candidateName of candidates) {
        const candidate = join(dir, candidateName);
        if (await isRunnableFile(candidate)) return candidate;
      }
    }
    return undefined;
  }

  for (const dir of dirs) {
    const candidate = join(dir, trimmed);
    if (await isRunnableFile(candidate)) return candidate;
  }
  return undefined;
}

function resolveT3Home(env?: NodeJS.ProcessEnv, t3HomeOverride?: string): string | undefined {
  if (t3HomeOverride !== undefined) {
    return t3HomeOverride.trim() || undefined;
  }
  const effectiveEnv = env ?? process.env;
  if (effectiveEnv.THOUGHT_TOUR_T3_HOME !== undefined) {
    return effectiveEnv.THOUGHT_TOUR_T3_HOME.trim() || undefined;
  }
  if (effectiveEnv.T3_HOME !== undefined) {
    return effectiveEnv.T3_HOME.trim() || undefined;
  }
  return join(effectiveEnv.HOME || effectiveEnv.USERPROFILE || homedir(), ".t3");
}

async function resolveT3ManagedAntigravity(
  env?: NodeJS.ProcessEnv,
  t3HomeOverride?: string
): Promise<{ resolvedCommand: string; args: string[]; cotNote: string } | undefined> {
  try {
    const t3Home = resolveT3Home(env, t3HomeOverride);
    if (!t3Home) return undefined;

    const platformKey = `${process.platform}-${process.arch}`;
    const binName = process.platform === "win32" ? "antigravity.exe" : "antigravity";
    const toolBase = join(t3Home, "tools", "antigravity-acp", platformKey);
    const versionsDir = join(toolBase, "versions");

    let binaryPath: string | undefined;
    const activeRaw = await readFile(join(toolBase, "active.json"), "utf8").catch(() => "");
    if (activeRaw) {
      try {
        const parsed = JSON.parse(activeRaw) as { releaseId?: unknown };
        const releaseId = typeof parsed?.releaseId === "string" ? parsed.releaseId.trim() : "";
        if (releaseId && releaseId !== "." && releaseId !== ".." && !/[\\/]/.test(releaseId)) {
          const candidate = join(versionsDir, releaseId, binName);
          if (await isRunnableFile(candidate)) {
            binaryPath = candidate;
          }
        }
      } catch {
        // Ignore malformed active.json and scan versions/ instead.
      }
    }

    if (!binaryPath) {
      const entries = await readdir(versionsDir, { withFileTypes: true }).catch(() => []);
      const runnables: Array<{ path: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = join(versionsDir, entry.name, binName);
        if (!(await isRunnableFile(candidate))) continue;
        const info = await stat(candidate).catch(() => undefined);
        runnables.push({ path: candidate, mtimeMs: info?.mtimeMs ?? 0 });
      }
      runnables.sort((a, b) => b.mtimeMs - a.mtimeMs);
      binaryPath = runnables[0]?.path;
    }

    if (!binaryPath) return undefined;

    const providersBase = join(t3Home, "userdata", "providers", "antigravity");
    const providerEntries = await readdir(providersBase, { withFileTypes: true }).catch(() => []);
    const providerCandidates: Array<{ dir: string; hasAcpDir: boolean; mtimeMs: number }> = [];
    for (const entry of providerEntries) {
      if (!entry.isDirectory()) continue;
      const dir = join(providersBase, entry.name);
      const acpStat = await stat(join(dir, "antigravity-acp")).catch(() => undefined);
      const configStat = await stat(join(dir, "config")).catch(() => undefined);
      const hasAcpDir = Boolean(acpStat?.isDirectory());
      const hasConfigDir = Boolean(configStat?.isDirectory());
      if (!hasAcpDir && !hasConfigDir) continue;
      const dirStat = hasAcpDir ? acpStat : await stat(dir).catch(() => undefined);
      providerCandidates.push({
        dir,
        hasAcpDir,
        mtimeMs: dirStat?.mtimeMs ?? 0
      });
    }
    providerCandidates.sort((a, b) => Number(b.hasAcpDir) - Number(a.hasAcpDir) || b.mtimeMs - a.mtimeMs);
    const providerDir = providerCandidates[0]?.dir;
    const args = providerDir
      ? ["acp", "--gemini-dir", providerDir, "--app-data-dir", "antigravity-acp"]
      : ["acp"];

    return {
      resolvedCommand: binaryPath,
      args,
      cotNote: "T3 Code 托管 antigravity acp 通道（可选回退；若 PATH 已安装 agy 将优先使用 agy）"
    };
  } catch {
    return undefined;
  }
}

export async function discoverAcpAgents(options?: {
  env?: NodeJS.ProcessEnv;
  skipCommandCheck?: boolean;
  t3Home?: string;
}): Promise<AcpAgentPreset[]> {
  const results = await Promise.all(
    ACP_AGENT_SPECS.map(async (spec) => {
      if (spec.id === "custom") {
        return presetFromSpec(spec, undefined, true);
      }
      if (options?.skipCommandCheck) {
        return presetFromSpec(spec, undefined, false);
      }
      const candidates = [spec.command, ...(spec.commandAliases ?? [])].filter(Boolean);
      for (const candidate of candidates) {
        const resolved = await resolveCommandOnPath(candidate, options?.env);
        if (resolved) {
          return presetFromSpec(spec, resolved, true, candidate);
        }
      }
      if (spec.id === "antigravity") {
        const managed = await resolveT3ManagedAntigravity(options?.env, options?.t3Home);
        if (managed) {
          return presetFromSpec(spec, managed.resolvedCommand, true, undefined, managed.args, managed.cotNote);
        }
      }
      return presetFromSpec(spec, undefined, false);
    })
  );
  return results;
}

async function resolveWindowsNodeShim(shimPath: string): Promise<{ executable: string; prefixArgs: string[] } | undefined> {
  const raw = await readFile(shimPath, "utf8").catch(() => "");
  if (!raw) return undefined;
  const shimDir = dirname(shimPath);
  const patterns = [
    /"%_prog%"\s+"%dp0%\\?([^"]+\.(?:js|mjs|cjs))"\s*%\*/i,
    /node(?:\.exe)?\s+"%~?dp0\\?([^"]+\.(?:js|mjs|cjs))"\s*%\*/i,
    /"%~?dp0\\?node\.exe"\s+"%~?dp0\\?([^"]+\.(?:js|mjs|cjs))"\s*%\*/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(raw);
    if (!match?.[1]) continue;
    const scriptPath = resolve(shimDir, match[1]);
    if (await isRunnableFile(scriptPath)) {
      return { executable: process.execPath, prefixArgs: [scriptPath] };
    }
  }
  return undefined;
}

async function resolveSpawnTarget(
  resolvedCommand: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<{ command: string; args: string[] }> {
  if (process.platform !== "win32") {
    return { command: resolvedCommand, args: [...args] };
  }

  const ext = extname(resolvedCommand).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const nodeShim = await resolveWindowsNodeShim(resolvedCommand);
    if (nodeShim) {
      return {
        command: nodeShim.executable,
        args: [...nodeShim.prefixArgs, ...args]
      };
    }
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", resolvedCommand, ...args]
    };
  }

  if (ext === ".ps1") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCommand, ...args]
    };
  }

  if (!ext) {
    const head = await readFile(resolvedCommand, "utf8").catch(() => "");
    if (head.startsWith("#!")) {
      const bashPath =
        (await resolveCommandOnPath("bash", env))
        ?? (await (async () => {
          const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
          return (await isRunnableFile(gitBash)) ? gitBash : undefined;
        })());
      if (bashPath) {
        return {
          command: bashPath,
          args: [resolvedCommand, ...args]
        };
      }
    }
  }

  return { command: resolvedCommand, args: [...args] };
}

export async function spawnAcpProcess(
  commandOrPath: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv }
): Promise<ChildProcessWithoutNullStreams> {
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
  const resolved = isAbsolute(commandOrPath) && (await isRunnableFile(commandOrPath))
    ? commandOrPath
    : await resolveCommandOnPath(commandOrPath, mergedEnv);
  if (!resolved) {
    throw new Error(`ACP agent executable not found: ${commandOrPath}`);
  }
  const target = await resolveSpawnTarget(resolved, args, mergedEnv);
  return spawn(target.command, target.args, {
    cwd: options.cwd,
    env: mergedEnv,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true
  });
}

export function terminateProcessTree(child: ChildProcess | null | undefined): void {
  if (!child || child.killed) return;
  try {
    child.stdin?.end();
  } catch {
    // Ignore closed stdin.
  }
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill();
    } catch {
      // Ignore already exited child processes.
    }
    return;
  }

  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {
        // Ignore already terminated process.
      }
    });
    return;
  }

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // Ignore exit race.
    }
  }, 1_500);
  forceTimer.unref?.();
}
