import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const CHUNK_RELOAD_KEY = "thought-tour:chunk-reload-ts";

const CHUNK_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Expected a JavaScript module script/i;

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === "string"
        ? error
        : "";
  return CHUNK_ERROR_RE.test(message);
}

/**
 * Reloads the page at most once within `cooldownMs` when a stale HTML shell requests
 * an outdated hashed JS/CSS chunk that was removed after a rebuild.
 */
export function triggerOnceChunkReload(cooldownMs = 10_000): boolean {
  if (typeof window === "undefined") return false;
  try {
    const now = Date.now();
    const raw = window.sessionStorage.getItem(CHUNK_RELOAD_KEY);
    const last = raw ? Number(raw) : 0;
    if (Number.isFinite(last) && last > 0 && now - last < cooldownMs) {
      return false;
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

export function lazyWithReload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>
): LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((error) => {
      if (isChunkLoadError(error) && triggerOnceChunkReload()) {
        return new Promise<{ default: T }>(() => {});
      }
      throw error;
    })
  );
}
