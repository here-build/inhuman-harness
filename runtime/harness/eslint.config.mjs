import { nodeProject } from "@-internal-/eslint-configs";

export default [
  ...nodeProject(import.meta.dirname),
  { ignores: ["src/server/__process__/machine-runtime-bin.mjs"] },
];
