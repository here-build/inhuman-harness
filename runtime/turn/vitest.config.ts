import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The research corpus floor is hermetic (`research-floor.test.ts`). Live LM Studio tests stay in `packages/harness` (`pnpm research`).
    include: ["src/**/__tests__/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    restoreMocks: true,
  },
});
