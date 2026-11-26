import { nodeProject } from "@-internal-/eslint-configs";

export default [
  { ignores: ["stories/**"] },
  ...nodeProject(import.meta.dirname),
  {
    files: ["src/**"],
    // The exported transcript renders in the browser; Node owns its test host.
    settings: { browserslistOpts: { env: "browser" } },
    rules: {
      "import-x/no-nodejs-modules": "error",
    },
  },
  {
    files: ["src/**/__tests__/**", "src/**/*.test.ts", "src/**/*.test.tsx"],
    settings: { browserslistOpts: { env: "node" } },
    rules: {
      "import-x/no-nodejs-modules": "off",
    },
  },
];
