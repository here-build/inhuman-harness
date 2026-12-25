import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { normalizeDefinitions, resolveReferences } from "@inhuman.tools/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";

import {
  createMachineRuntimePlugin,
  MACHINE_RUNTIME_BOTS,
  MACHINE_RUNTIME_PLUGIN_NAME,
  MACHINE_RUNTIME_TOOL_NAMES,
} from "../index.js";

describe("plugin-machine-runtime", () => {
  const dirs: string[] = [];

  function tempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("registers the 9 local tools, 8 coding bots, and machineRuntimeSchemeCapability", () => {
    const plugin = createMachineRuntimePlugin();
    const normalized = resolveReferences(
      normalizeDefinitions(plugin, MACHINE_RUNTIME_PLUGIN_NAME),
      MACHINE_RUNTIME_PLUGIN_NAME,
    );
    expect({
      pluginName: MACHINE_RUNTIME_PLUGIN_NAME,
      tools: MACHINE_RUNTIME_TOOL_NAMES,
      bots: MACHINE_RUNTIME_BOTS.map((bot) => bot.name),
      envCapNames: normalized.envCapabilities.map((cap) => cap.name),
    }).toEqual({
      pluginName: "@inhuman.tools/plugin-machine-runtime",
      tools: ["read_file", "list_dir", "grep", "glob", "fff_search", "write_file", "edit_file", "multi_edit", "shell"],
      bots: [
        "quick-search",
        "explore",
        "implementer",
        "test-writer",
        "security-auditor",
        "design-writer",
        "design-reviewer",
        "reviewer",
      ],
      envCapNames: ["harness/machine-runtime"],
    });
  });

  it("activates local workspaceEnv with jailed readModuleFile and returns undefined for virtual projects", async () => {
    const plugin = createMachineRuntimePlugin();
    const virtualResult = await plugin.activateProject?.(
      { kernelId: "k1", projectId: "p1", kind: "virtual", workspacePath: "virtual://p1" },
      {},
    );
    expect(virtualResult).toBeUndefined();

    const workspace = tempDir("mr-ws-");
    const outside = tempDir("mr-out-");
    writeFileSync(path.join(workspace, "lib.scm"), "(define x 1)\n");
    writeFileSync(path.join(workspace, "AGENTS.md"), "keep it minimal\n");
    writeFileSync(path.join(outside, "secret.scm"), "(define secret 2)\n");
    symlinkSync(path.join(outside, "secret.scm"), path.join(workspace, "escape.scm"));

    const activated = await plugin.activateProject?.(
      { kernelId: "k1", projectId: "p2", kind: "local", workspacePath: workspace },
      {},
    );
    expect(activated?.workspaceEnv).toBeDefined();
    const env = activated!.workspaceEnv!;
    expect(await env.readModuleFile!(workspace, "lib.scm")).toBe("(define x 1)\n");
    await expect(env.readModuleFile!(workspace, "../escape.scm")).rejects.toThrow(/escapes|no such file/);
    await expect(env.readModuleFile!(workspace, "escape.scm")).rejects.toThrow(/escapes/);
    expect(env.loadInstructions!().map((item) => item.text)).toEqual(["keep it minimal"]);
    expect(env.captureEnv!().cwd).toBe(workspace);
    expect(env.isGitShellCommand!("git status")).toBe(true);
    expect(env.isGitShellCommand!("echo hi")).toBe(false);
    activated?.[Symbol.dispose]?.();
  });
});
