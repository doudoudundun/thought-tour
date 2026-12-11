import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hasSecretPathSegment } from "@thought-tour/shared";

/**
 * Watches the parent directory of a single active inspected file (1 FD max)
 * so external IDE/terminal saves — including atomic rename saves — emit a debounced
 * change callback without risking EMFILE or leaking watchers.
 */
export class ActiveFileWatcher {
  private watcher?: FSWatcher;
  private watchedDir?: string;
  private target?: { repoRoot: string; relPath: string; fileName: string };
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly debounceMs = 180) {}

  watch(
    repoRoot: string,
    relPath: string,
    onChanged: (repoRoot: string, relPath: string) => void
  ): void {
    if (this.closed || !repoRoot || !relPath || hasSecretPathSegment(relPath)) return;
    const normalizedRel = relPath.replace(/\\/g, "/");
    if (
      this.target?.repoRoot === repoRoot &&
      this.target.relPath === normalizedRel &&
      this.watcher
    ) {
      return;
    }

    const absPath = join(repoRoot, normalizedRel);
    const parentDir = dirname(absPath);
    const fileName = basename(absPath);
    if (!fileName) return;

    this.target = { repoRoot, relPath: normalizedRel, fileName };
    if (this.watcher && this.watchedDir === parentDir) {
      return;
    }

    this.closeWatcherOnly();
    try {
      const watcher = watch(parentDir, { persistent: false }, (_eventType, changedName) => {
        const current = this.target;
        if (this.closed || !current) return;
        if (changedName) {
          const nameStr = typeof changedName === "string" ? changedName : String(changedName);
          const matches =
            process.platform === "win32" || process.platform === "darwin"
              ? nameStr.toLowerCase() === current.fileName.toLowerCase()
              : nameStr === current.fileName;
          if (!matches) return;
        }
        clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined;
          const active = this.target;
          if (this.closed || !active) return;
          onChanged(active.repoRoot, active.relPath);
        }, this.debounceMs);
        this.debounceTimer.unref();
      });
      watcher.on("error", () => {
        this.stop();
      });
      this.watcher = watcher;
      this.watchedDir = parentDir;
    } catch {
      this.stop();
    }
  }

  private closeWatcherOnly(): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore close errors
      }
      this.watcher = undefined;
    }
    this.watchedDir = undefined;
  }

  stop(): void {
    this.target = undefined;
    this.closeWatcherOnly();
  }

  dispose(): void {
    this.closed = true;
    this.stop();
  }
}
