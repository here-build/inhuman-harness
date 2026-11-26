import { nodeProject } from "@-internal-/eslint-configs";

export default [
  ...nodeProject(import.meta.dirname),
  {
    files: ["src/__stories__/**/*.ts", "src/__stories__/**/*.tsx"],
    rules: {
      // Stories include sibling packages' unexported story worlds via tsconfig.json.
      "import-x/no-relative-packages": "off",
    },
  },
];
