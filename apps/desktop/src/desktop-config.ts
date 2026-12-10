import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_WINDOW_ID, WINDOW_ID_PATTERN } from "@thought-tour/shared";

export interface DesktopRuntimePaths {
  webDist: string;
  skillsDir: string;
  serverRuntime: string;
  preloadScript: string;
  iconPng?: string;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SavedWindowBounds extends Rect {
  isMaximized?: boolean;
}

export const DEFAULT_WINDOW_WIDTH = 1440;
export const DEFAULT_WINDOW_HEIGHT = 900;
export const MIN_WINDOW_WIDTH = 960;
export const MIN_WINDOW_HEIGHT = 640;

const PATH_START_MARKER = "__THOUGHT_TOUR_PATH_START__";
const PATH_END_MARKER = "__THOUGHT_TOUR_PATH_END__";

export { PATH_START_MARKER, PATH_END_MARKER };

/**
 * Resolves embedded server, web assets, skills, and icons across both
 * local monorepo development (`apps/desktop/dist`) and packaged Electron builds (`process.resourcesPath`).
 */
export function resolveDesktopRuntimePaths(options: {
  isPackaged: boolean;
  distDir: string;
  resourcesPath?: string;
}): DesktopRuntimePaths {
  const { isPackaged, distDir, resourcesPath } = options;
  const resourceBase = isPackaged && resourcesPath ? resourcesPath : distDir;
  const webDist = join(resourceBase, "web");
  const skillsDir = join(resourceBase, "skills");
  const serverRuntime = join(distDir, "server-runtime.cjs");
  const preloadScript = join(distDir, "preload.cjs");

  const iconCandidates = [
    join(resourceBase, "icon.png"),
    join(dirname(distDir), "build", "icon.png"),
    join(distDir, "icon.png")
  ];
  const iconPng = iconCandidates.find((candidate) => existsSync(candidate));

  return {
    webDist,
    skillsDir,
    serverRuntime,
    preloadScript,
    ...(iconPng ? { iconPng } : {})
  };
}

/**
 * Returns the ordered port candidates to bind for the embedded loopback server.
 * Tries 4318 first (allowing VS Code companion interoperability when no standalone daemon is active),
 * falls back to stable desktop port 4320 (preserving localStorage origin across restarts),
 * and finally 0 (ephemeral OS-assigned loopback port).
 */
export function resolvePreferredPorts(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = env.THOUGHT_TOUR_DESKTOP_PORT?.trim() || env.THOUGHT_TOUR_PORT?.trim();
  if (raw) {
    if (/^\d+$/.test(raw)) {
      const parsed = Number(raw);
      if (parsed >= 0 && parsed <= 65_535) {
        return parsed === 0 ? [0] : [parsed, 0];
      }
    }
  }
  return [4318, 4320, 0];
}

/** Strict navigation allowlist: only permits same-origin loopback URLs inside Electron BrowserWindows. */
export function isAllowedLocalNavigation(targetUrl: string, serverOrigin: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    const origin = new URL(serverOrigin);
    return (
      parsed.origin === origin.origin &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
    );
  } catch {
    return false;
  }
}

/** Allows opening external web links only for safe http/https URLs. */
export function isSafeExternalUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** Extracts a validated ThoughtTour window ID (`?win=...`) from a local URL. */
export function extractWindowIdFromUrl(targetUrl: string): string {
  try {
    const parsed = new URL(targetUrl);
    const raw = parsed.searchParams.get("win")?.trim();
    if (raw && WINDOW_ID_PATTERN.test(raw)) return raw;
  } catch {
    // Fall back to default window ID.
  }
  return DEFAULT_WINDOW_ID;
}

/** Builds a local workbench URL for a given server origin and optional windowId. */
export function buildDesktopWindowUrl(serverOrigin: string, windowId?: string): string {
  const url = new URL(serverOrigin);
  const clean = windowId?.trim();
  if (clean && clean !== DEFAULT_WINDOW_ID && WINDOW_ID_PATTERN.test(clean)) {
    url.searchParams.set("win", clean);
  } else {
    url.searchParams.delete("win");
  }
  return url.toString();
}

/**
 * Validates saved window bounds against currently connected displays so disconnected
 * monitors never strand the window off-screen.
 */
export function clampWindowBounds(
  saved: Partial<SavedWindowBounds> | null | undefined,
  displays: readonly Rect[]
): SavedWindowBounds {
  const primary = displays[0] ?? {
    x: 0,
    y: 0,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT
  };
  const width = Math.max(
    MIN_WINDOW_WIDTH,
    Math.min(
      primary.width,
      typeof saved?.width === "number" && Number.isFinite(saved.width)
        ? Math.round(saved.width)
        : DEFAULT_WINDOW_WIDTH
    )
  );
  const height = Math.max(
    MIN_WINDOW_HEIGHT,
    Math.min(
      primary.height,
      typeof saved?.height === "number" && Number.isFinite(saved.height)
        ? Math.round(saved.height)
        : DEFAULT_WINDOW_HEIGHT
    )
  );

  const fallbackX = Math.round(primary.x + Math.max(0, (primary.width - width) / 2));
  const fallbackY = Math.round(primary.y + Math.max(0, (primary.height - height) / 2));

  if (
    typeof saved?.x !== "number" ||
    !Number.isFinite(saved.x) ||
    typeof saved?.y !== "number" ||
    !Number.isFinite(saved.y)
  ) {
    return { x: fallbackX, y: fallbackY, width, height, isMaximized: Boolean(saved?.isMaximized) };
  }

  const sx = Math.round(saved.x);
  const sy = Math.round(saved.y);
  const visibleOnSomeDisplay = displays.some((area) => {
    const overlapX = Math.min(sx + width, area.x + area.width) - Math.max(sx, area.x);
    const overlapY = Math.min(sy + height, area.y + area.height) - Math.max(sy, area.y);
    return overlapX >= 120 && overlapY >= 80;
  });

  if (!visibleOnSomeDisplay) {
    return { x: fallbackX, y: fallbackY, width, height, isMaximized: Boolean(saved.isMaximized) };
  }

  return { x: sx, y: sy, width, height, isMaximized: Boolean(saved.isMaximized) };
}

/** Extracts PATH emitted between sentinel markers from a macOS login shell invocation. */
export function parseLoginShellPath(output: string): string | undefined {
  const startIdx = output.indexOf(PATH_START_MARKER);
  if (startIdx < 0) return undefined;
  const contentStart = startIdx + PATH_START_MARKER.length;
  const endIdx = output.indexOf(PATH_END_MARKER, contentStart);
  if (endIdx < 0) return undefined;
  const extracted = output.slice(contentStart, endIdx).trim();
  return extracted.length > 0 ? extracted : undefined;
}

/** Merges multiple PATH strings cleanly, preserving order and removing duplicates. */
export function mergePathEntries(
  parts: readonly (string | undefined)[],
  delimiter: string = process.platform === "win32" ? ";" : ":"
): string {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    for (const rawEntry of part.split(delimiter)) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      const key = delimiter === ";" ? entry.toLowerCase() : entry;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(entry);
    }
  }
  return result.join(delimiter);
}

/** Extracts an optional repository directory passed on the command line (ignoring Electron flags). */
export function extractRepoArgFromArgv(argv: readonly string[], isPackaged: boolean): string | undefined {
  const startIndex = isPackaged ? 1 : 2;
  for (let i = startIndex; i < argv.length; i++) {
    const arg = argv[i]?.trim();
    if (!arg || arg.startsWith("-")) continue;
    if (arg.endsWith(".cjs") || arg.endsWith(".js") || arg.endsWith(".ts")) continue;
    return resolve(arg);
  }
  return undefined;
}
