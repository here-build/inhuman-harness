import { defineConfig } from "vitest/config";

const resolve = {
  dedupe: ["@inhuman.tools/harness-ui", "@inhuman.tools/model", "react", "react-dom", "mobx-react-lite"],
};

export const webLogicFiles = [
  "src/__tests__/css-isolation.test.ts",
  "src/__tests__/workflow-causal.test.ts",
  "src/__tests__/workflow-feed.test.ts",
  "src/__tests__/workflow-fold.test.ts",
  "src/__tests__/workflow-iteration-flow.test.ts",
  "src/__tests__/workflow-layout.test.ts",
  "src/__tests__/workflow-region-geometry.test.ts",
  "src/__tests__/workflow-region-nesting-helpers.test.ts",
  "src/__tests__/workflow-region-nesting.test.ts",
  "src/__tests__/workflow-scope-dag.test.ts",
  "src/__tests__/workflow-value-summary.test.ts",
  "src/client/__tests__/dial.test.ts",
  "src/client/__tests__/location.test.ts",
  "src/client/__tests__/remote.test.ts",
  "src/server/__tests__/listen.test.ts",
  "src/shell/__tests__/ask-risk.test.ts",
  "src/shell/__tests__/bot-mcp.test.ts",
  "src/shell/__tests__/cover.test.ts",
  "src/shell/__tests__/embed.test.ts",
  "src/shell/__tests__/highlight.test.ts",
  "src/shell/__tests__/lang.test.ts",
  "src/shell/__tests__/light.test.ts",
  "src/shell/__tests__/model-choice.test.ts",
  "src/shell/__tests__/path.test.ts",
  "src/shell/__tests__/rail.test.ts",
  "src/shell/__tests__/sticky-beats.test.ts",
  "src/shell/__tests__/syntax-wasm.test.ts",
  "src/shell/__tests__/tool-receipt.test.ts",
];

export default defineConfig({
  resolve,
  test: {
    include: ["src/**/__tests__/**/*.test.ts", "src/**/__visual__/**/*.test.ts"],
    projects: [
      {
        extends: false,
        resolve,
        test: {
          name: "logic",
          environment: "node",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          include: webLogicFiles,
        },
      },
      {
        extends: false,
        resolve,
        test: {
          name: "visual",
          environment: "node",
          setupFiles: ["./src/__tests__/setup-happy-dom.ts"],
          testTimeout: 60_000,
          hookTimeout: 60_000,
          include: ["src/**/__tests__/**/*.test.ts", "src/**/__visual__/**/*.test.ts"],
          exclude: webLogicFiles,
          fileParallelism: false,
        },
      },
    ],
  },
});
