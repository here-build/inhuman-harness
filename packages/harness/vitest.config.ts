import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const dedupe = ["@here.build/arrival", "@inhuman.tools/model"];

const srcRoot = fileURLToPath(new URL("./src", import.meta.url));
const alias = [{ find: /^#harness\/(.*)\.js$/, replacement: `${srcRoot}/$1` }];

function packageResolve() {
  return {
    alias,
    // SessionTurn extends Job (jobs dist → model). One Model registry.
    dedupe,
  };
}

const serverPool = {
  pool: "forks" as const,
  fileParallelism: false,
  testTimeout: 30_000,
  hookTimeout: 30_000,
};

export default defineConfig({
  resolve: packageResolve(),
  test: {
    environment: "node",
    restoreMocks: true,
    // `projects` alone leaves the top-level include unset, so IDE integrations
    // that read config.test.include discover nothing. Vitest still runs only
    // the named projects.
    // Whitelist. __process__ is Large. The TUI's projects live in
    // packages/harness-tui/vitest.config.ts, the CLI's in packages/inhuman/vitest.config.ts.
    // A new src/<area>/__tests__ directory stays out of logic until it is listed.
    include: ["src/**/__tests__/**/*.test.ts", "src/**/__process__/**/*.test.ts"],
    projects: [
      {
        // Vitest 5 merges the root config into inline projects by default; keep each project on its own include.
        extends: false,
        resolve: packageResolve(),
        test: {
          name: "logic",
          environment: "node",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          restoreMocks: true,
          include: [
            "src/__tests__/**/*.test.ts",
            "src/auxiliary-models/**/__tests__/**/*.test.ts",
            "src/builtin-tools/**/__tests__/**/*.test.ts",
            "src/connections/**/__tests__/**/*.test.ts",
            "src/extensions/**/__tests__/**/*.test.ts",
            "src/protocol/**/__tests__/**/*.test.ts",
            "src/providers/**/__tests__/**/*.test.ts",
            "src/runtime/**/__tests__/**/*.test.ts",
            "src/tool-runtime/**/__tests__/**/*.test.ts",
          ],
        },
      },
      {
        // Vitest 5 merges the root config into inline projects by default; keep each project on its own include.
        extends: false,
        resolve: packageResolve(),
        test: {
          name: "server",
          environment: "node",
          restoreMocks: true,
          ...serverPool,
          include: ["src/server/**/__tests__/**/*.test.ts"],
        },
      },
      {
        // Vitest 5 merges the root config into inline projects by default; keep each project on its own include.
        extends: false,
        resolve: packageResolve(),
        test: {
          name: "server-process",
          environment: "node",
          restoreMocks: true,
          ...serverPool,
          include: ["src/**/__process__/**/*.test.ts"],
        },
      },
      {
        // Vitest 5 merges the root config into inline projects by default; keep each project on its own include.
        extends: false,
        resolve: packageResolve(),
        test: {
          name: "research",
          environment: "node",
          restoreMocks: true,
          include: [
            "src/policy-processor/__research__/**/*.test.ts",
            "src/providers/openai-compat/__research__/**/*.test.ts",
          ],
          fileParallelism: false,
          testTimeout: 10_800_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
