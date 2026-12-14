import { afterEach, describe, expect, it, vi } from "vitest";
import { canRunSharedTransition, runSharedTransition } from "./sharedTransitions.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubTransitionEnv(opts: {
  surface?: string;
  platform?: string;
  embed?: string;
  reducedMotion?: boolean;
  startViewTransition?: ReturnType<typeof vi.fn>;
}) {
  const dataset: Record<string, string | undefined> = {};
  if (opts.surface) dataset.surface = opts.surface;
  if (opts.platform) dataset.platform = opts.platform;
  if (opts.embed) dataset.embed = opts.embed;

  vi.stubGlobal("document", {
    documentElement: { dataset },
    ...(opts.startViewTransition ? { startViewTransition: opts.startViewTransition } : {})
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: Boolean(opts.reducedMotion) })
  });
  return dataset;
}

describe("sharedTransitions", () => {
  it("gates View Transitions to active Liquid Glass surfaces without reduced motion", () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });

    stubTransitionEnv({ surface: "liquid-glass", startViewTransition });
    expect(canRunSharedTransition()).toBe(true);

    stubTransitionEnv({ surface: "liquid-glass", embed: "vscode", startViewTransition });
    expect(canRunSharedTransition()).toBe(false);

    stubTransitionEnv({ surface: "liquid-glass", reducedMotion: true, startViewTransition });
    expect(canRunSharedTransition()).toBe(false);

    stubTransitionEnv({ startViewTransition });
    expect(canRunSharedTransition()).toBe(false);

    // Windows transparent DWM Acrylic WebView2 skips full-viewport ViewTransition snapshots to avoid flashing.
    stubTransitionEnv({ surface: "liquid-glass", platform: "windows", startViewTransition });
    expect(canRunSharedTransition()).toBe(false);
    const winUpdate = vi.fn();
    runSharedTransition(winUpdate, { kind: "overlay" });
    expect(winUpdate).toHaveBeenCalledTimes(1);
    expect(startViewTransition).not.toHaveBeenCalled();
  });

  it("sets and clears data-transition-kind and guards nested calls", async () => {
    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const observedKinds: Array<string | undefined> = [];

    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished, skipTransition: vi.fn() };
    });

    const dataset = stubTransitionEnv({ surface: "liquid-glass", startViewTransition });
    const inner = vi.fn();

    runSharedTransition(
      () => {
        observedKinds.push(dataset.transitionKind);
        // Nested calls inside an active transition callback must run synchronously without re-entering.
        runSharedTransition(inner, { kind: "overlay" });
      },
      { kind: "layout" }
    );

    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(observedKinds).toEqual(["layout"]);
    expect(dataset.transitionKind).toBe("layout");

    resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    expect(dataset.transitionKind).toBeUndefined();
  });

  it("falls back cleanly when startViewTransition is unavailable or throws", () => {
    stubTransitionEnv({ surface: "liquid-glass" });
    const update1 = vi.fn();
    runSharedTransition(update1, { kind: "theme" });
    expect(update1).toHaveBeenCalledTimes(1);

    const broken = vi.fn(() => {
      throw new Error("transition aborted");
    });
    const dataset = stubTransitionEnv({ surface: "liquid-glass", startViewTransition: broken });
    const update2 = vi.fn();
    runSharedTransition(update2, { kind: "lens" });
    expect(update2).toHaveBeenCalledTimes(1);
    expect(dataset.transitionKind).toBeUndefined();
  });
});
