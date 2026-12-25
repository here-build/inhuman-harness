import { nodeProject } from "@-internal-/eslint-configs";

export default [
  ...nodeProject(import.meta.dirname),
  {
    files: [
      "src/index.ts",
      "src/catalog-core.ts",
      "src/render.ts",
      "src/schema.ts",
      "src/toolkit.ts",
      "src/types.ts",
      "src/shipped-catalog.ts",
    ],
    rules: {
      "import-x/no-nodejs-modules": "error",
    },
  },
];
