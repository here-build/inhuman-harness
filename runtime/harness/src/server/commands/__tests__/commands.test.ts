import { describe, expect, it, vi } from "vitest";

import {
  buildCommandCatalog,
  describeCommandSurface,
  describeCommands,
  executeCommand,
  type CommandSession,
} from "../index.js";

function createFakeSession() {
  const events: string[] = [];
  const kvs: Record<string, string | undefined> = {
    connection: "openai",
    model: "gpt-5",
    reasoningEffort: "medium",
    mode: "assistant",
  };
  let title = "Initial";
  let standingPermissionMode: "manual" | "auto" | "yolo" = "manual";
  let resident = false;

  const session: CommandSession = {
    sessionId: "sess-1",
    root: {
      get title() {
        return title;
      },
      path: "/workspace/demo",
      kvs,
      get standingPermissionMode() {
        return standingPermissionMode;
      },
      skills: [
        { name: "review", description: "Review the current diff" },
        { name: "ship", description: "Prepare a release" },
      ],
      agent: {
        spec: {
          get resident() {
            return resident;
          },
        },
      },
    },
    project: {
      projectId: "proj-1",
      path: "/workspace/demo",
      effectiveEnabledPlugins: new Set(["goal", "plan"]),
      doc: {
        root: {
          pluginsConfigured: true,
          commands: {
            goal: { description: "Manage session goal", plugin: "goal" },
          },
          bots: {
            reviewer: { description: "Code review bot" },
          },
        },
      },
    },
    kernel: {
      doc: {
        root: {
          connections: {
            openai: {
              driver: "openai-compat",
              name: "OpenAI",
              status: "ready",
              models: ["gpt-5", "gpt-5-mini"],
            },
            github: {
              driver: "mcp-stdio",
              name: "GitHub MCP",
              status: "ready",
            },
          },
          commands: {},
          bots: {
            planner: { description: "Global planner bot" },
          },
        },
      },
      effectiveEnabledPluginNames: () => new Set(["goal", "plan"]),
      isPermissionModeAllowed: (mode) => mode !== "yolo" || true,
      behavior: {
        packages: () => [
          { name: "goal", version: "1.0.0" },
          { name: "plan", version: "1.0.0" },
          { name: "unused", version: "0.1.0" },
        ],
      },
    },
    rename: vi.fn(async (nextTitle: string) => {
      events.push(`rename:${nextTitle}`);
      title = nextTitle;
      return { title };
    }),
    patchSettings: vi.fn(async (patch) => {
      events.push(`patch:${JSON.stringify(patch)}`);
      if (patch.mode !== undefined) kvs.mode = patch.mode ?? undefined;
      if (patch.model !== undefined) kvs.model = patch.model ?? undefined;
      if (patch.connectionId !== undefined) kvs.connection = patch.connectionId ?? undefined;
      if (patch.reasoningEffort !== undefined) kvs.reasoningEffort = patch.reasoningEffort ?? undefined;
      if (patch.disabledMcpConnections) {
        for (const [id, disabled] of Object.entries(patch.disabledMcpConnections)) {
          kvs[`mcp-disabled:${id}`] = disabled ? "1" : undefined;
        }
      }
      return { ok: true as const };
    }),
    compact: vi.fn(async (input) => {
      events.push(`compact:${input.focus ?? ""}`);
      return { accepted: true };
    }),
    setPermissionMode: vi.fn(async (mode) => {
      events.push(`perm:${mode}`);
      standingPermissionMode = mode;
      return { mode };
    }),
    setResident: vi.fn(async (nextResident: boolean) => {
      events.push(`resident:${nextResident}`);
      resident = nextResident;
      return { resident };
    }),
    invokePluginAction: vi.fn(async (input) => {
      events.push(`plugin:${input.plugin}:${input.action}`);
      return { ok: true as const, value: { notice: `${input.plugin} ${input.action} ok` } };
    }),
  };

  return {
    session,
    events,
    get resident() {
      return resident;
    },
    get title() {
      return title;
    },
    get standingPermissionMode() {
      return standingPermissionMode;
    },
    kvs,
  };
}

describe("daemon commands", () => {
  it("builds merged catalog with built-ins, session skills, and enabled plugin commands", () => {
    const { session } = createFakeSession();
    const catalog = buildCommandCatalog(session);
    const verbs = catalog.map((entry) => entry.verb);

    for (const builtin of [
      "compact",
      "rename",
      "new",
      "quit",
      "agentic",
      "background",
      "rewind",
      "undo",
      "model",
      "effort",
      "permissions",
      "plugins",
      "mcp",
      "connect",
      "skills",
      "bots",
    ]) {
      expect(verbs).toContain(builtin);
    }

    expect(catalog.find((entry) => entry.verb === "review")).toMatchObject({ source: "skill" });
    expect(catalog.find((entry) => entry.verb === "ship")).toMatchObject({ source: "skill" });
    expect(catalog.find((entry) => entry.verb === "goal")).toMatchObject({
      source: "plugin",
      plugin: "goal",
      hasSurface: true,
    });
    expect(catalog.find((entry) => entry.verb === "plan")).toMatchObject({
      source: "plugin",
      plugin: "plan",
      hasSurface: true,
    });
  });

  it("describes /model and /permissions surfaces with selected state and filtering", () => {
    const { session } = createFakeSession();

    const modelRes = describeCommands(session, { verb: "model" });
    expect(modelRes.surface).toMatchObject({
      kind: "choices",
      title: "Models",
    });
    if (modelRes.surface?.kind === "choices") {
      expect(modelRes.surface.choices).toHaveLength(2);
      expect(modelRes.surface.choices.find((c) => c.label === "gpt-5")?.selected).toBe(true);
      expect(modelRes.surface.choices.find((c) => c.label === "gpt-5-mini")?.selected).toBe(false);
    }

    const filteredModel = describeCommandSurface(session, "model", "mini");
    expect(filteredModel?.kind).toBe("choices");
    if (filteredModel?.kind === "choices") {
      expect(filteredModel.choices.map((c) => c.label)).toEqual(["gpt-5-mini"]);
    }

    const permSurface = describeCommandSurface(session, "permissions");
    expect(permSurface).toMatchObject({ kind: "choices", title: "Permissions" });
    if (permSurface?.kind === "choices") {
      expect(permSurface.choices.map((c) => c.id)).toEqual(["manual", "auto", "yolo"]);
      expect(permSurface.choices.find((c) => c.id === "manual")?.selected).toBe(true);
    }
  });

  it("executes /rename, /agentic, /background (resident before quit), /new, /quit, /rewind, /undo, /permissions mode, and plugin commands", async () => {
    const fake = createFakeSession();

    const renamed = await executeCommand(fake.session, { verb: "rename", rawArgs: "Deep Refactor" });
    expect(renamed).toEqual({ status: "done", notice: 'Session renamed to "Deep Refactor".' });
    expect(fake.title).toBe("Deep Refactor");

    const agenticOn = await executeCommand(fake.session, { verb: "agentic", rawArgs: "on" });
    expect(agenticOn).toEqual({ status: "done", notice: "Agentic mode enabled." });
    expect(fake.kvs.mode).toBe("agentic");

    const agenticToggle = await executeCommand(fake.session, { verb: "agentic" });
    expect(agenticToggle).toEqual({ status: "done", notice: "Agentic mode disabled." });
    expect(fake.kvs.mode).toBe("assistant");

    // /background MUST set resident = true BEFORE returning quit client_effect
    const bg = await executeCommand(fake.session, { verb: "background" });
    expect(bg).toEqual({
      status: "client_effect",
      effect: "quit",
      notice: "Session marked resident in background.",
    });
    expect(fake.resident).toBe(true);
    expect(fake.session.setResident).toHaveBeenCalledWith(true);

    const nextSession = await executeCommand(fake.session, { verb: "new", rawArgs: "Investigate flaky test" });
    expect(nextSession).toEqual({
      status: "client_effect",
      effect: "new_session",
      draft: "Investigate flaky test",
    });

    const quit = await executeCommand(fake.session, { verb: "quit" });
    expect(quit).toEqual({ status: "client_effect", effect: "quit" });

    const rewind = await executeCommand(fake.session, { verb: "rewind" });
    expect(rewind).toEqual({ status: "client_effect", effect: "enter_rewind" });

    const undo = await executeCommand(fake.session, { verb: "undo" });
    expect(undo).toEqual({ status: "client_effect", effect: "enter_rewind" });

    const perm = await executeCommand(fake.session, { verb: "permissions", rawArgs: "mode auto" });
    expect(perm).toEqual({
      status: "done",
      notice: "Permission mode set to auto.",
      refreshVerb: "permissions",
    });
    expect(fake.standingPermissionMode).toBe("auto");

    const badPerm = await executeCommand(fake.session, { verb: "permissions", rawArgs: "mode invalid" });
    expect(badPerm.status).toBe("error");

    const goal = await executeCommand(fake.session, { verb: "goal", rawArgs: "Ship W3-C" });
    expect(goal).toEqual({
      status: "done",
      notice: "goal run ok",
      refreshVerb: "goal",
    });
    expect(fake.session.invokePluginAction).toHaveBeenCalledWith({
      plugin: "goal",
      action: "run",
      input: { rawArgs: "Ship W3-C", text: "Ship W3-C" },
    });
  });
});
