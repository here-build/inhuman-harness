import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const harnessSrcRoot = fileURLToPath(new URL("./runtime/harness/src", import.meta.url));

// Logic gate only. Visual lives in __visual__, Large tests in __process__,
// research in package research configs. Those directories are outside this
// include, so a root `vitest` run does not paint frames or spawn daemons.
// Per-package `pnpm test` is the CI entry. Harness logic is a directory
// whitelist in runtime/harness/vitest.config.ts.
export default defineConfig({
  resolve: { alias: [{ find: /^#harness\/(.*)\.js$/, replacement: `${harnessSrcRoot}/$1` }] },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [
      "surfaces/*/src/**/__tests__/**/*.test.ts",
      "plane/*/src/**/__tests__/**/*.test.ts",
      "runtime/*/src/**/__tests__/**/*.test.ts",
      "ui/*/src/**/__tests__/**/*.test.ts",
      "env-capabilities/*/src/**/__tests__/**/*.test.ts",
      "extras/*/src/**/__tests__/**/*.test.ts",
    ],
    environment: "node",
  },
});
