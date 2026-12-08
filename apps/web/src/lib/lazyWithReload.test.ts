import { describe, expect, it } from "vitest";
import { isChunkLoadError } from "./lazyWithReload.js";

describe("lazyWithReload", () => {
  it("recognizes stale Vite dynamic chunk errors", () => {
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:4318/assets/DshDrawer-old.js"))).toBe(true);
    expect(isChunkLoadError(new Error("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError("ChunkLoadError: Loading chunk 12 failed.")).toBe(true);
    expect(isChunkLoadError("Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of \"text/html\".")).toBe(true);
  });

  it("ignores unrelated runtime errors", () => {
    expect(isChunkLoadError(new Error("Cannot read properties of undefined (reading 'toLowerCase')"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});
