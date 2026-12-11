import { defineConfig } from "vitest/config";

// Test files share one dev database, so they run one after another.
export default defineConfig({
  test: { fileParallelism: false, testTimeout: 30000, hookTimeout: 30000, setupFiles: ["./src/test/setup.ts"] },
});
