import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 20_000,
    poolOptions: {
      forks: {
        maxForks: 4
      },
      threads: {
        maxThreads: 4
      }
    }
  }
});
