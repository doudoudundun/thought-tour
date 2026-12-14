import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopCloseWindow,
  desktopIsWindowMaximized,
  desktopMinimizeWindow,
  desktopSyncWindowTheme,
  desktopToggleMaximizeWindow,
  resolveDesktopPlatform,
  shouldShowWindowsWindowControls
} from "./desktopBridge.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubBrowser(overrides: {
  search?: string;
  platform?: string;
  desktop?: boolean;
  datasetPlatform?: string;
  userAgent?: string;
  invoke?: ReturnType<typeof vi.fn>;
} = {}) {
  vi.stubGlobal("document", {
    documentElement: {
      dataset: overrides.datasetPlatform ? { platform: overrides.datasetPlatform } : {}
    }
  });
  vi.stubGlobal("navigator", {
    platform: overrides.userAgent ?? "Win32",
    userAgent: overrides.userAgent ?? "Windows NT 10.0"
  });
  vi.stubGlobal("window", {
    location: { search: overrides.search ?? "" },
    __THOUGHT_TOUR_DESKTOP__: overrides.desktop,
    __THOUGHT_TOUR_PLATFORM__: overrides.platform,
    __TAURI_INTERNALS__: overrides.invoke ? { invoke: overrides.invoke } : undefined
  });
}

describe("desktopBridge", () => {
  it("resolves desktop platform from query, globals, dataset, and UA", () => {
    stubBrowser({ platform: "windows", userAgent: "MacIntel" });
    expect(resolveDesktopPlatform("")).toBe("windows");
    expect(resolveDesktopPlatform("?platform=macos")).toBe("macos");

    stubBrowser({ datasetPlatform: "macos", userAgent: "Win32" });
    expect(resolveDesktopPlatform("")).toBe("macos");

    stubBrowser({ userAgent: "Win32" });
    expect(resolveDesktopPlatform("")).toBe("windows");

    stubBrowser({ userAgent: "MacIntel" });
    expect(resolveDesktopPlatform("")).toBe("macos");
  });

  it("shows Windows window controls only on Windows desktop or explicit preview flag", () => {
    stubBrowser({ desktop: true, platform: "windows" });
    expect(shouldShowWindowsWindowControls()).toBe(true);

    stubBrowser({ desktop: true, platform: "macos" });
    expect(shouldShowWindowsWindowControls()).toBe(false);

    stubBrowser({ desktop: false, userAgent: "Win32", search: "?surface=liquid-glass" });
    expect(shouldShowWindowsWindowControls()).toBe(false);

    stubBrowser({ desktop: false, userAgent: "Win32", search: "?surface=liquid-glass&controls=1" });
    expect(shouldShowWindowsWindowControls()).toBe(true);
  });

  it("invokes Tauri window commands and degrades safely outside Tauri", async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === "plugin:window|is_maximized" ? true : undefined));
    stubBrowser({ desktop: true, platform: "windows", invoke });

    await desktopMinimizeWindow();
    await desktopToggleMaximizeWindow();
    await desktopCloseWindow();
    const maximized = await desktopIsWindowMaximized();
    await desktopSyncWindowTheme("light");

    expect(maximized).toBe(true);
    expect(invoke).toHaveBeenCalledWith("plugin:window|minimize", {});
    expect(invoke).toHaveBeenCalledWith("plugin:window|toggle_maximize", {});
    expect(invoke).toHaveBeenCalledWith("plugin:window|close", {});
    expect(invoke).toHaveBeenCalledWith("plugin:window|is_maximized", {});
    expect(invoke).toHaveBeenCalledWith("plugin:window|set_theme", { value: "light" });

    // Outside Tauri, every helper resolves cleanly without throwing.
    stubBrowser({ desktop: false });
    await expect(desktopMinimizeWindow()).resolves.toBeUndefined();
    await expect(desktopIsWindowMaximized()).resolves.toBe(false);
    await expect(desktopSyncWindowTheme("dark")).resolves.toBeUndefined();
  });
});
