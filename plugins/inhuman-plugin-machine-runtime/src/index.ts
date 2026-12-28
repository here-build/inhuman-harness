import { InhumanPlugin, InhumanTool } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import { MACHINE_RUNTIME_BOTS } from "./bots.js";
import { DIST_TOOLS } from "./dist-tools.js";
import { createMachineWorkspaceEnv } from "./env.js";
import { FileFinderPool, runWithFileFinderPool } from "./finder.js";
import { machineRuntimeSchemeCapability } from "./scheme-capability.js";
import { cleanupSessionShellSpills, shellTool } from "./shell-tool.js";

export { machineRuntimeSchemeCapability } from "./scheme-capability.js";

export { MACHINE_RUNTIME_BOTS } from "./bots.js";
export { MAX_FILE_READ_BYTES, MAX_FILE_WRITE_BYTES } from "./bounds.js";
export { DIST_TOOLS, ToolError, asToolResult, constrainQuery, type ToolResult } from "./dist-tools.js";
export { captureEnv, createMachineWorkspaceEnv, readWorkspaceModuleFile, withInstructions } from "./env.js";
export {
  FileFinderPool,
  disposeDefaultFinders,
  finderFor,
  releaseDefaultFinder,
  runWithFileFinderPool,
} from "./finder.js";
export { applyFuzzyEdit, type FuzzyEditResult, type FuzzyMatchStage } from "./fuzzy-match.js";
export { cleanupSessionShellSpills, shellTool } from "./shell-tool.js";

export const MACHINE_RUNTIME_PLUGIN_NAME = "@inhuman.tools/plugin-machine-runtime";
export const WORKSPACE_ENVIRONMENT_SLOT = "workspace-environment";

export const MACHINE_RUNTIME_TOOLS = [...DIST_TOOLS, shellTool] as const;

export const MACHINE_RUNTIME_TOOL_NAMES: readonly string[] = MACHINE_RUNTIME_TOOLS.map((tool) => tool.name);

function withFinderPool(tool: InhumanTool<any, any>, pool: FileFinderPool): InhumanTool<any, any> {
  const def = tool.toToolDefinition();
  if (def.type !== "function") return tool;
  return new InhumanTool({
    name: def.name,
    description: def.description,
    class: def.class,
    representation: def.representation,
    input: def.input,
    output: def.output,
    continuation: def.continuation,
    triggersReactLoop: def.triggersReactLoop,
    isSideChannel: def.isSideChannel,
    tapeHidden: def.tapeHidden,
    exam: def.exam,
    question: def.question ?? undefined,
    effect: def.effect ?? undefined,
    caption: def.caption ?? undefined,
    run: (input, ctx) => runWithFileFinderPool(pool, () => def.run(input, ctx)),
  });
}

export const machineRuntimeProjectConfigSchema = z.object({
  cwd: z.string().min(1).optional(),
});

export function createMachineRuntimePlugin(): InhumanPlugin {
  const finders = new FileFinderPool();
  return new InhumanPlugin({
    exclusiveSlots: [WORKSPACE_ENVIRONMENT_SLOT],
    tools: MACHINE_RUNTIME_TOOLS.map((tool) => withFinderPool(tool, finders)),
    bots: MACHINE_RUNTIME_BOTS,
    envCapabilities: [machineRuntimeSchemeCapability],
    projectConfigSchema: machineRuntimeProjectConfigSchema,
    activateProject(ctx, rawConfig) {
      if (ctx.kind !== "local") return undefined;
      const parsed = machineRuntimeProjectConfigSchema.safeParse(rawConfig ?? {});
      const root = parsed.success && parsed.data.cwd !== undefined ? parsed.data.cwd : ctx.workspacePath;
      return {
        workspaceEnv: createMachineWorkspaceEnv(root),
        onSessionDispose: (sessionId) => cleanupSessionShellSpills(sessionId),
        [Symbol.dispose]() {
          finders.release(ctx.workspacePath);
          if (root !== ctx.workspacePath) {
            finders.release(root);
          }
        },
      };
    },
  });
}
