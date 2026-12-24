import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    restoreMocks: true,
    include: ["src/**/__tests__/**/*.test.ts"],
    projects: [
      {
        // Vitest 5 merges the root config into inline projects by default; keep each project on its own include.
        extends: false,
        test: {
          name: "logic",
          environment: "node",
          restoreMocks: true,
          include: [
            "src/interpreter/**/__tests__/**/*.test.ts",
            "src/tui/__tests__/**/*.test.ts",
          ],
        },
      },
      {
        extends: false,
        test: {
          name: "visual",
          environment: "node",
          restoreMocks: true,
          fileParallelism: false,
          testTimeout: 30_000,
          include: ["src/tui/__visual__/**/*.test.ts"],
        },
      },
    ],
  },
});
