import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const harnessSrc = fileURLToPath(new URL("../../runtime/harness/src", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^#harness\/(.*)\.js$/, replacement: `${harnessSrc}/$1` }],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
