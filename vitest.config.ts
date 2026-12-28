import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { webLogicFiles } from "./surfaces/web/vitest.config.ts";
import { harnessUiLogicFiles } from "./ui/harness-ui/vitest.config.ts";

const harnessSrcRoot = fileURLToPath(new URL("./runtime/harness/src", import.meta.url));

// Logic gate only. Visual lives in __visual__ (or package `visual` projects),
// Large tests in __process__, research in package research configs. Those
// suites are outside this include, so a root `vitest` run does not paint
// frames or spawn daemons. Per-package `pnpm test` is the CI entry. Harness
// logic is a directory whitelist in runtime/harness/vitest.config.ts.
export default defineConfig({
  resolve: { alias: [{ find: /^#harness\/(.*)\.js$/, replacement: `${harnessSrcRoot}/$1` }] },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [
      "surfaces/!(web)/src/**/__tests__/**/*.test.ts",
      ...webLogicFiles.map((file) => `surfaces/web/${file}`),
      "plane/*/src/**/__tests__/**/*.test.ts",
      "runtime/*/src/**/__tests__/**/*.test.ts",
      "ui/!(harness-ui)/src/**/__tests__/**/*.test.ts",
      ...harnessUiLogicFiles.map((file) => `ui/harness-ui/${file}`),
      "env-capabilities/*/src/**/__tests__/**/*.test.ts",
      "extras/*/src/**/__tests__/**/*.test.ts",
    ],
    environment: "node",
  },
});
