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

  it("focuses an already-open popup window instead of switching tabs, and falls back to switching in-place when closed or navigated away", () => {
    const fakePopup = {
      closed: false,
      name: "thought-tour-win:w-beta",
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

    expect(openBrowserWindow("w-beta")).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/?win=w-beta", "thought-tour-win:w-beta");

    const switchInPlace = vi.fn();
    expect(focusOrSwitchToWindow("w-beta", switchInPlace)).toBe("focused-popup");
    expect(fakePopup.focus).toHaveBeenCalledTimes(2);
    expect(switchInPlace).not.toHaveBeenCalled();

    // If that popup later switched in-place to a different window, do NOT focus the wrong window.
    (fakePopup as { name: string }).name = "thought-tour-win:w-gamma";
    expect(focusOrSwitchToWindow("w-beta", switchInPlace)).toBe("switched-in-place");
    expect(switchInPlace).toHaveBeenCalledWith("w-beta");

    // Re-track a fresh popup and verify closed fallback.
    switchInPlace.mockClear();
    (fakePopup as { name: string }).name = "thought-tour-win:w-beta";
    expect(openBrowserWindow("w-beta")).toBe(true);
    (fakePopup as { closed: boolean }).closed = true;
    expect(focusOrSwitchToWindow("w-beta", switchInPlace)).toBe("switched-in-place");
    expect(switchInPlace).toHaveBeenCalledWith("w-beta");
  });
});
