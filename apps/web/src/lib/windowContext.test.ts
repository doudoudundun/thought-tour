import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWindowUrl,
  focusOrSwitchToWindow,
  getActiveWindowId,
  normalizeClientWindowId,
  openBrowserWindow,
  resetTrackedPopupsForTest,
  setActiveWindowId
} from "./windowContext.js";

afterEach(() => {
  resetTrackedPopupsForTest();
  setActiveWindowId("default", { syncUrl: false });
  vi.restoreAllMocks();
});

describe("windowContext helpers", () => {
  it("normalizes window IDs and builds clean URLs", () => {
    expect(normalizeClientWindowId("")).toBe("default");
    expect(normalizeClientWindowId("w-abc123")).toBe("w-abc123");
    expect(normalizeClientWindowId("../evil")).toBe("default");

    expect(buildWindowUrl("default", "http://127.0.0.1:4318/?win=w-1&theme=light&embed=vscode")).toBe(
      "/?theme=light"
    );
    expect(buildWindowUrl("w-repo2", "http://127.0.0.1:4318/?theme=dark")).toBe(
      "/?theme=dark&win=w-repo2"
    );
  });

  it("switches in-place reliably even when an opener or popup handle exists, and reactivates named tabs via openBrowserWindow", () => {
    const fakePopup = {
      closed: false,
      name: "thought-tour-win:w-beta",
      location: { href: "http://127.0.0.1:4318/?win=w-beta" },
      focus: vi.fn()
    } as unknown as Window;
    const fakeOpener = {
      closed: false,
      name: "thought-tour-win:default",
      focus: vi.fn()
    } as unknown as Window;

    const openSpy = vi.fn(() => fakePopup);
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:4318/"),
      history: { state: null, replaceState: vi.fn() },
      open: openSpy,
      name: "thought-tour-win:default",
      opener: null
    });

    setActiveWindowId("default", { syncUrl: false });
    expect(getActiveWindowId()).toBe("default");

    // First popout opens the target URL with a named window handle.
    expect(openBrowserWindow("w-beta")).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/?win=w-beta", "thought-tour-win:w-beta");

    // Second popout reactivates the existing named tab via window.open("", targetName) without reloading.
    expect(openBrowserWindow("w-beta")).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith("", "thought-tour-win:w-beta");
    expect(fakePopup.focus).toHaveBeenCalledTimes(2);

    // focusOrSwitchToWindow always switches in-place instead of trusting silent-no-op cross-tab .focus().
    const switchInPlace = vi.fn();
    expect(focusOrSwitchToWindow("w-beta", switchInPlace)).toBe("switched-in-place");
    expect(switchInPlace).toHaveBeenCalledWith("w-beta");

    // Switching from a child tab back to its opener also switches in-place reliably.
    switchInPlace.mockClear();
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:4318/?win=w-beta"),
      history: { state: null, replaceState: vi.fn() },
      open: openSpy,
      name: "thought-tour-win:w-beta",
      opener: fakeOpener
    });
    setActiveWindowId("w-beta", { syncUrl: false });
    expect(focusOrSwitchToWindow("default", switchInPlace)).toBe("switched-in-place");
    expect(switchInPlace).toHaveBeenCalledWith("default");
    expect(fakeOpener.focus).not.toHaveBeenCalled();

    // Switching to the currently active window is a no-op returning "already-here".
    switchInPlace.mockClear();
    expect(focusOrSwitchToWindow("w-beta", switchInPlace)).toBe("already-here");
    expect(switchInPlace).not.toHaveBeenCalled();
  });
});
