export const packageName = "@inhuman.tools/harness";
export const binName = "harness-daemon";
export const binPath = "./dist/server/bin.js";
export const exportPaths = [".", "./server", "./testkit"];
export const files = [
  "dist",
  "compact.scm",
  "compact.prompt",
  "src/server/defaults/commands",
  "src/server/defaults/system-prompt",
  "src/server/defaults/compact.scm",
  "src/server/defaults/index.ts",
  "src/server/defaults/policy-asset.ts",
  "!**/__tests__/**",
];
export const packedIncludes = [
  "src/server/defaults/compact.scm",
  "src/server/defaults/commands/connect.scm",
  "src/server/defaults/commands/model.scm",
  "src/server/defaults/commands/mcp.scm",
  "src/server/defaults/system-prompt/system-prompt.scm",
  "src/server/defaults/system-prompt/SYSTEM.md",
  "src/server/defaults/system-prompt/preamble.hbs",
  "src/server/defaults/system-prompt/tools.hbs",
  "compact.scm",
  "package.json",
];
export const packLabel = "harness";
export const barrel = "packages/harness/src/server/index.ts";
// The core's test door, by source alias (inside the core) and by package name (from a shell's tests).
export const testkitSpecifiers = ["#harness/server/testkit", "#/server/testkit", "@/server/testkit", "@inhuman.tools/harness/testkit"];
export const compositionNeedle = "/composition";
