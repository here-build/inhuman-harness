import { nodeProject } from "@-internal-/eslint-configs";

export default [{ ignores: ["wasm/**"] }, ...nodeProject(import.meta.dirname)];
