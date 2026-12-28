import { defineConfig } from "vitest/config";

export const harnessUiLogicFiles = [
  "src/__tests__/attachments.test.ts",
  "src/__tests__/connect-error.test.ts",
  "src/__tests__/inline-script.test.ts",
  "src/__tests__/lanes.test.ts",
  "src/__tests__/provider-list.test.ts",
  "src/__tests__/skill-slash.test.ts",
  "src/__tests__/wire-account.test.ts",
];

export default defineConfig({
  test: {
    include: ["src/**/__tests__/**/*.test.{ts,tsx}", "src/**/*.test.{ts,tsx}"],
    projects: [
      {
        extends: false,
        test: {
          name: "logic",
          environment: "node",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          restoreMocks: true,
          include: harnessUiLogicFiles,
        },
      },
      {
        extends: false,
        test: {
          name: "visual",
          environment: "node",
          setupFiles: ["./src/__tests__/setup-happy-dom.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          restoreMocks: true,
          include: ["src/**/__tests__/**/*.test.{ts,tsx}", "src/**/*.test.{ts,tsx}"],
          exclude: harnessUiLogicFiles,
        },
      },
    ],
  },
});
