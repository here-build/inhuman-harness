import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const harnessSrcRoot = fileURLToPath(new URL("../../packages/harness/src", import.meta.url));
const alias = [{ find: /^#\/(.*)\.js$/, replacement: `${harnessSrcRoot}/$1` }];
const dedupe = ["mobx"];

export default defineConfig({
  resolve: { alias, dedupe },
  test: {
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
    pool: "forks",
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
