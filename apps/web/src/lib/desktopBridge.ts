export type DesktopPlatform = "windows" | "macos" | "other";

interface TauriInternalsLike {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __THOUGHT_TOUR_SURFACE__?: string;
    __THOUGHT_TOUR_DESKTOP__?: boolean;
    __THOUGHT_TOUR_PLATFORM__?: string;
    __TAURI_INTERNALS__?: TauriInternalsLike;
  }
}

export function resolveDesktopPlatform(search = typeof window !== "undefined" ? window.location.search : ""): DesktopPlatform {
  if (typeof window === "undefined") return "other";
  const params = new URLSearchParams(search);
  const explicit =
    params.get("platform") ||
    window.__THOUGHT_TOUR_PLATFORM__ ||
    document.documentElement.dataset.platform;
  if (explicit === "windows" || explicit === "macos") {
    return explicit;
  }
  const ua = typeof navigator !== "undefined" ? `${navigator.platform || ""} ${navigator.userAgent || ""}` : "";
  if (/Mac|iPhone|iPad|iPod/i.test(ua)) return "macos";
  if (/Win/i.test(ua)) return "windows";
  return "other";
}

export function isDesktopApp(): boolean {
  return typeof window !== "undefined" && Boolean(window.__THOUGHT_TOUR_DESKTOP__);
}

export function shouldShowWindowsWindowControls(
  platform: DesktopPlatform = resolveDesktopPlatform(),
  search = typeof window !== "undefined" ? window.location.search : ""
): boolean {
  if (typeof window === "undefined") return false;
  if (platform !== "windows") return false;
  if (isDesktopApp()) return true;
  const params = new URLSearchParams(search);
  return params.get("surface") === "liquid-glass" && params.get("controls") === "1";
}

async function invokeWindowCommand<T = void>(
  command: string,
  args: Record<string, unknown> = {}
): Promise<T | undefined> {
  if (typeof window === "undefined") return undefined;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") return undefined;
  try {
    return await invoke<T>(`plugin:window|${command}`, args);
  } catch {
    return undefined;
  }
}

export async function desktopMinimizeWindow(): Promise<void> {
  await invokeWindowCommand("minimize");
}

export async function desktopToggleMaximizeWindow(): Promise<void> {
  await invokeWindowCommand("toggle_maximize");
}

export async function desktopCloseWindow(): Promise<void> {
  await invokeWindowCommand("close");
}

export async function desktopIsWindowMaximized(): Promise<boolean> {
  const result = await invokeWindowCommand<boolean>("is_maximized");
  return Boolean(result);
}

export async function desktopSyncWindowTheme(theme: "dark" | "light"): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeWindowCommand("set_theme", { value: theme });
}
