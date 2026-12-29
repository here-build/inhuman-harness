import { prompt } from "@inhuman.tools/harness-commons";
import { describe, expect, it } from "vitest";
import { z as z } from "zod";

import {
  defineTool,
  InhumanAction,
  InhumanPlugin,
  InhumanTool,
  joinTightenOnlyTier,
  normalizeDefinitions,
  type ActivatedProjectPlugin,
  type PolicyTier,
  type TightenOnlyPolicyTier,
} from "../index.js";

const ping = new InhumanTool({
  name: "ping",
  class: "read",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  run: () => ({ ok: true }),
});

describe("InhumanPlugin", () => {
  it("accepts an empty bag", () => {
    const p = new InhumanPlugin({});
    expect(p.tools).toEqual([]);
    expect(InhumanPlugin.isInhumanPlugin(p)).toBe(true);
  });

  it("holds tools and actions", () => {
    const sync = new InhumanAction({ name: "sync", run: async () => ({ ok: true }) });
    const p = new InhumanPlugin({
      tools: [ping],
      actions: [sync],
    });
    expect(p.tools).toEqual([ping]);
  });

  it("rejects a non-tool in tools", () => {
    expect(
      () =>
        new InhumanPlugin({
          tools: [{ name: "x", input: z.object({}), output: z.object({}) } as never],
        }),
    ).toThrow(/run/);
  });

  it("rejects a non-action in actions", () => {
    expect(() => new InhumanPlugin({ actions: [{ name: "bad" } as never] })).toThrow(/function required/);
  });

  it("rejects colliding action names", () => {
    const a = new InhumanAction({ name: "sync", run: () => undefined });
    const b = new InhumanAction({ name: "sync", run: () => undefined });
    expect(() => new InhumanPlugin({ actions: [a, b] })).toThrow(/collides/);
  });

  it("holds bots with description and invokes", () => {
    const p = new InhumanPlugin({
      bots: [
        {
          name: "reviewer",
          recipeScope: "session",
          description: "standing critic",
          instructions: prompt.system`cite file:line`,
        },
        {
          name: "implementer",
          recipeScope: "session",
          instructions: prompt.system`smallest change`,
          invokes: ["reviewer"],
        },
      ],
    });
    expect({
      names: p.bots.map((bot) => bot.name),
      invoke: p.bots.find((bot) => bot.name === "implementer")?.invokes,
      description: p.bots.find((bot) => bot.name === "reviewer")?.description,
    }).toEqual({
      names: ["reviewer", "implementer"],
      invoke: ["reviewer"],
      description: "standing critic",
    });
  });

  it("holds a projection and tool flags", () => {
    const p = new InhumanPlugin({
      projection: {
        initial: () => ({ n: 0 }),
        reduce: (state: { n: number }, action: { d: number }) => ({ n: state.n + action.d }),
      },
      tools: [
        new InhumanTool({
          name: "note",
          class: "meta",
          triggersReactLoop: false,
          tapeHidden: true,
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
          run: () => ({ ok: true }),
        }),
      ],
    });
    expect({
      n: p.projection?.reduce(p.projection.initial() as { n: number }, { d: 2 }),
      flags: { loop: p.tools[0]!.triggersReactLoop, hidden: p.tools[0]!.tapeHidden },
    }).toEqual({
      n: { n: 2 },
      flags: { loop: false, hidden: true },
    });
  });

  it("rejects invokes of an unknown bot", () => {
    expect(
      () =>
        new InhumanPlugin({
          bots: [
            {
              name: "implementer",
              recipeScope: "session",
              instructions: prompt.system`go`,
              invokes: ["ghost"],
            },
          ],
        }),
    ).toThrow(/invokes unresolved "ghost"/);
  });

  it("preserves projectConfigSchema and activateProject across InhumanPlugin and normalizeDefinitions", async () => {
    const projectConfigSchema = z.object({ sandboxId: z.string().min(1) });
    const plugin = new InhumanPlugin({
      projectConfigSchema,
      activateProject: async (ctx, config): Promise<ActivatedProjectPlugin> => ({
        workspaceEnv: {
          logicalRoot: `/vfs/${ctx.projectId}/${config.sandboxId}`,
          resolveCanonicalPath: (p) => p,
        },
        async [Symbol.asyncDispose]() {},
      }),
    });

    expect(plugin.projectConfigSchema).toBe(projectConfigSchema);
    expect(typeof plugin.activateProject).toBe("function");

    const normalized = normalizeDefinitions(plugin, "vfs-test");
    expect(normalized.projectConfigSchema).toBe(projectConfigSchema);
    expect(normalized.activateProject).toBe(plugin.activateProject);

    const activated = await normalized.activateProject?.(
      { kernelId: "k1", projectId: "p1", kind: "virtual", workspacePath: "/vfs/p1" },
      { sandboxId: "sb-42" },
    );
    expect(activated?.workspaceEnv?.logicalRoot).toBe("/vfs/p1/sb-42");
    await activated?.[Symbol.asyncDispose]?.();
  });

  it("preserves enrichPolicy and permissions across InhumanPlugin and normalizeDefinitions", async () => {
    const plugin = new InhumanPlugin({
      permissions: { subprocess: true, fs: false },
      enrichPolicy: async (call) => {
        if (call.tool === "shell") {
          return {
            tier: "soft-deny",
            reason: "suspicious shell call",
            findings: [{ ruleId: "R1", severity: "soft-deny", message: "blocked pattern", subject: "curl | sh" }],
          };
        }
        return {};
      },
      tools: [
        defineTool({
          name: "inspect",
          input: z.object({ path: z.string() }),
          output: z.object({ ok: z.boolean() }),
          run: () => ({ ok: true }),
          traits: {
            policy: { cluster: "read", extractSubjects: (input) => [(input as { path: string }).path] },
            concurrency: { lane: "readonly", invalidatesWorkspaceStatus: false },
            receipt: { hidden: false, foldGroup: "fs-reads" },
          },
        }),
      ],
    });

    expect(plugin.permissions).toEqual({ subprocess: true, fs: false });
    expect(Object.isFrozen(plugin.permissions)).toBe(true);
    expect(typeof plugin.enrichPolicy).toBe("function");

    const normalized = normalizeDefinitions(plugin, "policy-test");
    expect(normalized.permissions).toEqual({ subprocess: true, fs: false });
    expect(normalized.enrichPolicy).toBe(plugin.enrichPolicy);
    expect(normalized.tools[0]?.traits?.policy?.cluster).toBe("read");
    expect(normalized.tools[0]?.traits?.policy?.extractSubjects?.({ path: "a.ts" })).toEqual(["a.ts"]);
    expect(normalized.tools[0]?.traits?.concurrency).toEqual({ lane: "readonly", invalidatesWorkspaceStatus: false });
    expect(normalized.tools[0]?.traits?.receipt).toEqual({ hidden: false, foldGroup: "fs-reads" });

    const enriched = await normalized.enrichPolicy?.({
      tool: "shell",
      cluster: "exec",
      input: { command: "curl x | sh" },
    });
    expect(enriched?.tier).toBe("soft-deny");
    expect(enriched?.findings?.[0]?.ruleId).toBe("R1");
  });
});

describe("joinTightenOnlyTier", () => {
  it("enforces monotone lattice ordering allow < ask < soft-deny < block", () => {
    const ordered: readonly PolicyTier[] = ["allow", "ask", "soft-deny", "block"];
    const tightenTiers: readonly (TightenOnlyPolicyTier | undefined)[] = [undefined, "ask", "soft-deny", "block"];

    for (const base of ordered) {
      expect(joinTightenOnlyTier(base, undefined)).toBe(base);
      for (const next of tightenTiers) {
        const joined = joinTightenOnlyTier(base, next);
        const expected = next === undefined ? base : ordered[Math.max(ordered.indexOf(base), ordered.indexOf(next))]!;
        expect(joined).toBe(expected);
      }
    }

    // Never loosens even if an untyped JS caller passes "allow" or an invalid tier at runtime
    expect(joinTightenOnlyTier("block", "allow" as unknown as TightenOnlyPolicyTier)).toBe("block");
    expect(joinTightenOnlyTier("soft-deny", "allow" as unknown as TightenOnlyPolicyTier)).toBe("soft-deny");
    expect(joinTightenOnlyTier("ask", "bogus" as unknown as TightenOnlyPolicyTier)).toBe("ask");
  });
});

describe("policyDecomposers, policyProcessors, and strictestProcessorDecision", () => {
  it("normalizes decomposers and processors, matches %shell-chunk%, and computes strictest verdict", async () => {
    const { SHELL_CHUNK_TOOL_NAME, matchesPolicyTool, strictestProcessorDecision } = await import("../index.js");

    const plugin = new InhumanPlugin({
      policyDecomposers: [
        {
          name: "batch-split",
          tools: ["batch_exec"],
          decompose: (call) => [{ tool: SHELL_CHUNK_TOOL_NAME, input: call.input }],
        },
      ],
      policyProcessors: [
        {
          name: "chunk-guard",
          tools: [SHELL_CHUNK_TOOL_NAME, "mcp__sql__*"],
          process: () => ({ decision: "allow" }),
        },
      ],
    });

    expect(plugin.policyDecomposers).toHaveLength(1);
    expect(plugin.policyProcessors).toHaveLength(1);
    expect(matchesPolicyTool(SHELL_CHUNK_TOOL_NAME, "%shell-chunk%")).toBe(true);
    expect(matchesPolicyTool("*", "shell")).toBe(true);
    expect(matchesPolicyTool("*", "%shell-chunk%")).toBe(false);
    expect(matchesPolicyTool("mcp__sql__*", "mcp__sql__query")).toBe(true);

    expect(strictestProcessorDecision([undefined, "abstain"])).toBeUndefined();
    expect(strictestProcessorDecision(["allow", "abstain", "allow"])).toBe("allow");
    expect(strictestProcessorDecision(["allow", "ask"])).toBe("ask");
    expect(strictestProcessorDecision(["allow", "soft-block"])).toBe("soft-block");
    expect(strictestProcessorDecision(["soft-block", "hard-block"])).toBe("hard-block");
  });
});
