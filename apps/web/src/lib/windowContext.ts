import { DEFAULT_WINDOW_ID, WINDOW_ID_PATTERN } from "@thought-tour/shared";

export const WINDOW_ID_HEADER = "X-Thought-Tour-Window";
const WINDOW_NAME_PREFIX = "thought-tour-win:";
const CHANNEL_NAME = "thought-tour-windows";

type WindowChannelMessage = {
  type: "focus-window";
  targetWindowId: string;
  message?: string;
};

let activeWindowId = DEFAULT_WINDOW_ID;
const openedPopups = new Map<string, Window>();

export function normalizeClientWindowId(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed || !WINDOW_ID_PATTERN.test(trimmed)) {
    return DEFAULT_WINDOW_ID;
  }
  return trimmed;
}

export function getInitialWindowId(): string {
  if (typeof window === "undefined") return DEFAULT_WINDOW_ID;
  try {
    const params = new URLSearchParams(window.location.search);
    return normalizeClientWindowId(params.get("win"));
  } catch {
    return DEFAULT_WINDOW_ID;
  }
}

export function getActiveWindowId(): string {
  return activeWindowId;
}

export function buildWindowUrl(windowId: string, baseHref?: string): string {
  const normalized = normalizeClientWindowId(windowId);
  const base = baseHref ?? (typeof window !== "undefined" ? window.location.href : "http://127.0.0.1/");
  const url = new URL(base);
  url.searchParams.delete("embed");
  if (normalized === DEFAULT_WINDOW_ID) {
    url.searchParams.delete("win");
  } else {
    url.searchParams.set("win", normalized);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

export function setActiveWindowId(
  nextWindowId: string,
  options: { syncUrl?: boolean; isVsCodeEmbed?: boolean } = {}
): string {
  const normalized = normalizeClientWindowId(nextWindowId);
  activeWindowId = normalized;
  if (typeof window === "undefined") return normalized;

  if (!options.isVsCodeEmbed) {
    try {
      window.name = `${WINDOW_NAME_PREFIX}${normalized}`;
    } catch {
      // Ignore cross-origin or restricted window.name assignments.
    }
  }

  if (options.syncUrl !== false) {
    try {
      const url = new URL(window.location.href);
      if (normalized === DEFAULT_WINDOW_ID) {
        url.searchParams.delete("win");
      } else {
        url.searchParams.set("win", normalized);
      }
      const nextRelative = `${url.pathname}${url.search}${url.hash}`;
      const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextRelative !== currentRelative) {
        window.history.replaceState(window.history.state, "", nextRelative);
      }
    } catch {
      // Ignore history errors in sandboxed/test contexts.
    }
  }

  return normalized;
}

function postFocusBroadcast(targetWindowId: string, message?: string): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME);
    const payload: WindowChannelMessage = { type: "focus-window", targetWindowId, message };
    channel.postMessage(payload);
    channel.close();
  } catch {
    // Ignore BroadcastChannel errors in private/restricted environments.
  }
}

export function subscribeWindowChannel(
  onFocusHighlight: (targetWindowId: string, message?: string) => void
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch {
    return () => {};
  }
  channel.onmessage = (event: MessageEvent<WindowChannelMessage>) => {
    const data = event.data;
    if (!data || data.type !== "focus-window") return;
    if (data.targetWindowId === activeWindowId) {
      onFocusHighlight(data.targetWindowId, data.message);
    }
  };
  return () => {
    try {
      channel.close();
    } catch {
      // Ignore close error.
    }
  };
}

export function openBrowserWindow(windowId: string): boolean {
  if (typeof window === "undefined") return false;
  const normalized = normalizeClientWindowId(windowId);
  const targetName = `${WINDOW_NAME_PREFIX}${normalized}`;
  const url = buildWindowUrl(normalized);
  const existing = openedPopups.get(normalized);
  if (existing && !existing.closed) {
    try {
      if (existing.name === targetName) {
        // Calling window.open("", targetName) inside a user gesture is honored by
        // Chromium/Firefox for activating an existing named tab, unlike bare .focus().
        const reactivated = window.open("", targetName) ?? existing;
        try {
          if (reactivated.location?.href === "about:blank") {
            reactivated.location.href = url;
          }
        } catch {
          // Ignore cross-origin location read errors.
        }
        reactivated.focus();
        openedPopups.set(normalized, reactivated);
        postFocusBroadcast(normalized);
        return true;
      }
      openedPopups.delete(normalized);
    } catch {
      openedPopups.delete(normalized);
    }
  }
  const popup = window.open(url, targetName);
  if (!popup) return false;
  openedPopups.set(normalized, popup);
  try {
    popup.focus();
  } catch {
    // Ignore focus error.
  }
  return true;
}

export function focusOrSwitchToWindow(
  targetWindowId: string,
  switchInPlace: (windowId: string) => void,
  noticeMessage?: string
): "already-here" | "focused-popup" | "switched-in-place" {
  const normalized = normalizeClientWindowId(targetWindowId);
  if (normalized === activeWindowId) return "already-here";

  // Clean up any stale popup handle whose tab closed or navigated to another windowId.
  const targetName = `${WINDOW_NAME_PREFIX}${normalized}`;
  const popup = openedPopups.get(normalized);
  if (popup) {
    try {
      if (popup.closed || popup.name !== targetName) {
        openedPopups.delete(normalized);
      }
    } catch {
      openedPopups.delete(normalized);
    }
  }

  // Modern browsers (Chrome/Edge/Safari/Firefox) silently ignore cross-tab
  // `window.opener.focus()` and `popup.focus()` calls to prevent focus hijacking,
  // with no error thrown. Always switch the active tab in-place so the user
  // immediately lands inside the target server window rather than getting stuck.
  switchInPlace(normalized);
  postFocusBroadcast(normalized, noticeMessage);
  return "switched-in-place";
}

/** Test helper to clear tracked popup handles. */
export function resetTrackedPopupsForTest(): void {
  openedPopups.clear();
}
