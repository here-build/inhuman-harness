import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ConnectionRow, ProjectRow, ScmResourceRow, StoredGrantRow } from "@inhuman.tools/harness-contract/schema";
import { InhumanAction, InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import type { FlowStep } from "@inhuman.tools/rpc/flow";
import { createLocalShapeTransport, LiveShape } from "@inhuman.tools/scope-plane";
import { mkdtemp, readJson } from "fs-extra";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { ChatGptDriverConnection } from "#harness/providers/chatgpt/index.js";
import { GrokDriverConnection } from "#harness/providers/grok/index.js";

import { createKernelTestClients, createTestExtraRpcPlanes, isRpcContractError } from "./rpc-test-helper.js";
import { callbackOf, hitCallback, parkedUrl } from "../../providers/auth/__tests__/browser.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";

const TASKS_PLUGIN_ROOT = fileURLToPath(new URL("../../../../../plugins/inhuman-plugin-tasks", import.meta.url));
const TIMEOUT = 8_000;

describe("kernel actions", () => {
  it("connection lifecycle: create flows, Electric connections lane, secrets privacy, patch, and direct delete", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-act-crud-"));
    const daemon = new KernelDaemon(root);
    await daemon.ready;
    const clients = createKernelTestClients(daemon, { extraRpcPlanes: createTestExtraRpcPlanes() });
    const connectionsShape = new LiveShape<string, ConnectionRow>(
      "connections",
      {},
      "id",
      undefined,
      createLocalShapeTransport(daemon.laneHub),
      { onDelta: () => undefined },
    );
    await connectionsShape.ready();
    onTestFinished(async () => {
      connectionsShape.dispose();
      clients.dispose();
      await daemon[Symbol.asyncDispose]();
    });

    const urlStep = await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "OpenAI-compatible",
    });
    expect(urlStep).toMatchObject({
      status: "needs_input",
      flowId: expect.any(String),
      step: { kind: "input", title: expect.stringMatching(/Base URL/) },
    });
    if (urlStep.status !== "needs_input") throw new Error("expected needs_input");
    expect(await connectionsOf(root)).toEqual({});

    const keyStep = await clients.flow.submit({
      flowId: urlStep.flowId,
      answer: { kind: "text", input: "https://example.test/v1" },
    });
    expect(keyStep).toMatchObject({
      status: "needs_input",
      flowId: urlStep.flowId,
      step: { kind: "input", title: expect.stringMatching(/API key/i), secret: true },
    });
    expect(await connectionsOf(root)).toEqual({});

    const skipped = await clients.flow.submit({
      flowId: urlStep.flowId,
      answer: { kind: "text", input: "" },
    });
    const afterSkip = await configOf(root);
    expect(skipped).toEqual({ status: "done", result: { connectionId: "example-test" } });
    expect(afterSkip).toMatchObject({
      connections: {
        "example-test": {
          driver: "openai-compat",
          name: "example.test",
          settings: { baseUrl: "https://example.test/v1" },
        },
      },
    });
    expect(afterSkip.connections["example-test"]).not.toHaveProperty("secrets");
    const afterSkipSecrets = existsSync(join(root, "secrets.json"))
      ? (((await readJson(join(root, "secrets.json"))) as { connections?: Record<string, unknown> }).connections ?? {})
      : {};
    expect(afterSkipSecrets).not.toHaveProperty("example-test");

    const openai = await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "OpenAI-compatible",
      settings: { baseUrl: "https://api.openai.com/v1" },
      secrets: { apiKey: "sk-test" },
    });
    const groq = await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "OpenAI-compatible",
      settings: { baseUrl: "https://api.groq.com/openai/v1" },
      secrets: { apiKey: "sk-test" },
    });
    expect({ openai, groq }).toEqual({
      openai: { status: "done", result: { connectionId: "openai" } },
      groq: { status: "done", result: { connectionId: "groq" } },
    });
    expect(await configOf(root)).toMatchObject({
      connections: {
        openai: { name: "OpenAI", settings: { baseUrl: "https://api.openai.com/v1" } },
        groq: { name: "Groq", settings: { baseUrl: "https://api.groq.com/openai/v1" } },
      },
    });

    const sentry = await clients.control.connections.create({
      source: { kind: "driver", driver: "mcp-http" },
      name: "sentry",
      settings: { url: "https://mcp.sentry.dev/mcp" },
      secrets: { token: "secret-token" },
    });
    const withSecrets = await configOf(root);
    expect(sentry).toEqual({ status: "done", result: { connectionId: "sentry" } });
    expect(withSecrets).toMatchObject({
      connections: {
        sentry: { driver: "mcp-http", name: "sentry", settings: { url: "https://mcp.sentry.dev/mcp" } },
      },
    });
    expect(withSecrets.connections.sentry).not.toHaveProperty("secrets");
    expect(JSON.stringify(withSecrets)).not.toContain("secret-token");
    expect(await readJson(join(root, "secrets.json"))).toEqual({
      connections: {
        openai: { apiKey: "sk-test" },
        groq: { apiKey: "sk-test" },
        "remote:machine": { machineId: expect.any(String) },
        sentry: { token: "secret-token" },
      },
    });

    // Electric connections lane reflects all non-secret fields
    const findSentry = () => connectionsShape.list.find((row) => row.connectionId === "sentry");
    await when(() => findSentry() !== undefined, { timeout: TIMEOUT });
    const sentryRow = findSentry()!;
    expect(sentryRow).toMatchObject({
      connectionId: "sentry",
      name: "sentry",
      driver: "mcp-http",
      abilityClaimJson: '["mcp"]',
      enabled: true,
      status: "idle",
      toolCount: 0,
      error: "",
    });
    expect(JSON.parse(sentryRow.settingsJson)).toEqual({ url: "https://mcp.sentry.dev/mcp" });
    expect(JSON.stringify(sentryRow)).not.toContain("secret-token");

    const mcpOnly = connectionsShape.list
      .filter((row) => (JSON.parse(row.abilityClaimJson) as string[]).includes("mcp"))
      .map((row) => row.connectionId);
    expect(mcpOnly).toEqual(["sentry"]);

    await expect(clients.control.connections.patch({ connectionId: "sentry", enabled: false })).resolves.toEqual({
      ok: true,
    });
    expect(await configOf(root)).toMatchObject({
      connections: { sentry: { settings: { enabled: false, url: "https://mcp.sentry.dev/mcp" } } },
    });
    await when(() => findSentry()?.status === "disabled", { timeout: TIMEOUT });
    expect(findSentry()).toMatchObject({
      enabled: false,
      status: "disabled",
    });

    // Delete removes connection and secrets directly without any confirmation park
    await expect(clients.control.connections.delete({ connectionId: "sentry" })).resolves.toEqual({ deleted: true });
    await expect(clients.control.connections.delete({ connectionId: "sentry" })).resolves.toEqual({ deleted: false });
    await when(() => findSentry() === undefined, { timeout: TIMEOUT });
    expect({
      sentry: "sentry" in (await connectionsOf(root)),
      secrets: Object.keys(
        ((await readJson(join(root, "secrets.json"))) as { connections: object }).connections,
      ).filter((key) => key !== "remote:machine"),
    }).toEqual({ sentry: false, secrets: ["openai", "groq"] });

    // Cancelling a connection creation flow via dismiss leaves connections unchanged
    const cancelFlow = await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "ToCancel",
    });
    expect(cancelFlow.status).toBe("needs_input");
    if (cancelFlow.status !== "needs_input") throw new Error("expected needs_input");
    await expect(clients.flow.submit({ flowId: "nope", answer: { kind: "dismiss" } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(clients.flow.submit({ flowId: cancelFlow.flowId, answer: { kind: "dismiss" } })).resolves.toEqual({
      status: "cancelled",
    });
    expect("tocancel" in (await connectionsOf(root))).toBe(false);

    // Direct delete of openai without confirmation park
    await expect(clients.control.connections.delete({ connectionId: "openai" })).resolves.toEqual({ deleted: true });
    expect("openai" in (await connectionsOf(root))).toBe(false);

    const invalidDelete = await clients.control.connections
      .delete({ connectionId: "  " })
      .catch((error: unknown) => error);
    expect(isRpcContractError(invalidDelete)).toBe(true);
    expect(invalidDelete).toMatchObject({ code: "BAD_REQUEST" });
  });

  it("MCP tool policy persists idempotent allow and exclusion updates via control.connections.patch", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-act-actions-"));
    const daemon = new KernelDaemon(root);
    await daemon.ready;
    const clients = createKernelTestClients(daemon);
    onTestFinished(async () => {
      clients.dispose();
      await daemon[Symbol.asyncDispose]();
    });

    const github = await clients.control.connections.create({
      source: { kind: "driver", driver: "mcp-http" },
      name: "github",
      settings: { url: "https://mcp.example/mcp" },
      secrets: { token: "t" },
    });
    expect(github).toEqual({ status: "done", result: { connectionId: "github" } });
    await expect(
      clients.control.connections.patch({
        connectionId: "github",
        settings: { alwaysAllow: ["get_issue"] },
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      clients.control.connections.patch({
        connectionId: "github",
        settings: { alwaysAllow: ["get_issue"] },
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      clients.control.connections.patch({
        connectionId: "github",
        excludedTools: ["merge_pull_request"],
      }),
    ).resolves.toEqual({ ok: true });
    expect(await configOf(root)).toMatchObject({
      connections: {
        github: {
          settings: {
            url: "https://mcp.example/mcp",
            alwaysAllow: ["get_issue"],
            tools: ["!merge_pull_request"],
          },
        },
      },
    });
    const missingPatch = await clients.control.connections
      .patch({ connectionId: "missing", excludedTools: ["merge_pull_request"] })
      .catch((error: unknown) => error);
    expect(isRpcContractError(missingPatch)).toBe(true);
    expect(missingPatch).toMatchObject({ code: "NOT_FOUND" });
  });

  it("authorization config validates before writing and clears the replica", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-act-actions-"));
    const daemon = new KernelDaemon(root);
    await daemon.ready;
    const clients = createKernelTestClients(daemon);
    onTestFinished(async () => {
      clients.dispose();
      await daemon[Symbol.asyncDispose]();
    });

    const badRisky = await clients.control.kernel
      .patchConfig({ authorization: { auto: { risky: "ask" } } })
      .catch((error: unknown) => error);
    expect(isRpcContractError(badRisky)).toBe(true);
    expect(badRisky).toMatchObject({ code: "BAD_REQUEST" });

    const badClass = await clients.control.kernel
      .patchConfig({ authorization: { auto: { classes: { "made-up": "allow" } } } })
      .catch((error: unknown) => error);
    expect(isRpcContractError(badClass)).toBe(true);
    expect(badClass).toMatchObject({ code: "BAD_REQUEST" });

    await expect(clients.control.kernel.patchConfig({ authorization: { auto: { preset: "full" } } })).resolves.toEqual({
      ok: true,
    });
    expect((await configOf(root)).authorization).toEqual({ auto: { preset: "full" } });
    expect(JSON.parse(daemon.doc.root.authorizationJson)).toEqual({ auto: { preset: "full" } });

    await expect(clients.control.kernel.patchConfig({ authorization: null })).resolves.toEqual({ ok: true });
    expect((await configOf(root)).authorization).toBeUndefined();
    expect(daemon.doc.root.authorizationJson).toBe("");
  });

  it("stored grants validate scope, persist, revoke, and expire across Electric grants lane", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-act-actions-"));
    const daemon = new KernelDaemon(root);
    await daemon.ready;
    const clients = createKernelTestClients(daemon);
    const grantsShape = new LiveShape<string, StoredGrantRow>(
      "grants",
      {},
      "id",
      undefined,
      createLocalShapeTransport(daemon.laneHub),
      { onDelta: () => undefined },
    );
    const globalGrantsShape = new LiveShape<string, StoredGrantRow>(
      "grants",
      { scope: "global" },
      "id",
      undefined,
      createLocalShapeTransport(daemon.laneHub),
      { onDelta: () => undefined },
    );
    await Promise.all([grantsShape.ready(), globalGrantsShape.ready()]);
    onTestFinished(async () => {
      grantsShape.dispose();
      globalGrantsShape.dispose();
      clients.dispose();
      await daemon[Symbol.asyncDispose]();
    });

    const subject = { kind: "command" as const, argv0: "make", spine: [] as string[], args: ["deploy"] };
    await expect(clients.control.grants.create({ scope: "project", subject })).resolves.toEqual({
      ok: false,
      reason: "invalid-scope",
    });
    await expect(
      clients.control.grants.create({
        scope: "global",
        subject: { kind: "path", cluster: "read", path: "/", depth: "subtree" },
      }),
    ).resolves.toEqual({ ok: false, reason: "fenced-path" });
    await expect(clients.control.grants.create({ scope: "session", scopeKey: "nope", subject })).resolves.toEqual({
      ok: false,
      reason: "unknown-session",
    });

    const added = await clients.control.grants.create({ scope: "project", scopeKey: "/p", subject });
    expect(added).toMatchObject({
      ok: true,
      row: { expiresAtMs: null, source: "settings", scope: "project" },
    });
    if (!added.ok) throw new Error("expected ok");

    const timed = await clients.control.grants.create({ scope: "global", subject, ttlMs: 1000 });
    expect(timed.ok).toBe(true);
    if (!timed.ok) throw new Error("expected ok");
    expect(timed.row.expiresAtMs!).toBeGreaterThan(Date.now());

    await when(() => grantsShape.rows.size === 2 && globalGrantsShape.rows.size === 1, { timeout: TIMEOUT });
    expect(grantsShape.list.map((row) => row.id).toSorted()).toEqual([added.grantId, timed.grantId].toSorted());
    expect(globalGrantsShape.list.map((row) => row.id)).toEqual([timed.grantId]);
    expect(JSON.parse(daemon.doc.root.grantsJson)).toHaveLength(2);

    await expect(clients.control.grants.revoke({ grantId: added.grantId })).resolves.toEqual({ revoked: true });
    await expect(clients.control.grants.revoke({ grantId: added.grantId })).resolves.toEqual({ revoked: false });
    expect(JSON.parse(daemon.doc.root.grantsJson)).toHaveLength(1);
    await when(() => grantsShape.rows.size === 1, { timeout: TIMEOUT });

    // an expired row is swept and removed from Electric grants lane
    expect(daemon.sweepGrants(Date.now() + 10_000)).toBe(1);
    await when(() => grantsShape.rows.size === 0, { timeout: TIMEOUT });

    // writing grants.json with an already-expired row is automatically swept on kernel boot
    const { writeFileSync } = await import("node:fs");
    const bootRoot = await mkdtemp(join(tmpdir(), "harness-grant-boot-sweep-"));
    writeFileSync(
      join(bootRoot, "grants.json"),
      JSON.stringify([
        {
          id: "expired_on_boot",
          scope: "global",
          scopeKey: "",
          subject,
          createdAtMs: 1_000,
          expiresAtMs: 2_000,
          source: "prompt",
          label: "`make deploy` (any other arguments)",
        },
        {
          id: "live_on_boot",
          scope: "global",
          scopeKey: "",
          subject,
          createdAtMs: 1_000,
          expiresAtMs: null,
          source: "settings",
          label: "`make deploy` (any other arguments)",
        },
      ]),
    );
    const bootDaemon = new KernelDaemon({ root: bootRoot });
    onTestFinished(async () => {
      await bootDaemon[Symbol.asyncDispose]();
    });
    await bootDaemon.ready;
    expect(bootDaemon.persistentGrants().map((row) => row.id)).toEqual(["live_on_boot"]);
  });

  it("projects, skills, bots, plugins, MCP registry, and local plane RPCs update Electric lanes cleanly without UI confirm parks", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-act-full-k-"));
    const workspace = await mkdtemp(join(tmpdir(), "harness-act-full-ws-"));
    const pickedDir = await mkdtemp(join(tmpdir(), "harness-act-pick-"));
    const home = await mkdtemp(join(tmpdir(), "harness-act-home-"));
    const prevHome = process.env.INHUMAN_HOME;
    process.env.INHUMAN_HOME = home;

    const pingPlugin = new InhumanPlugin({
      actions: [
        new InhumanAction({
          name: "echo",
          description: "Echo message",
          input: z.object({ msg: z.string() }),
          run: (args, ctx) => ({ msg: args.msg, scope: ctx.scope, projectId: ctx.projectId }),
        }),
      ],
    });

    const daemon = new KernelDaemon({
      root,
      runtimePlugins: { "ping-plugin": pingPlugin },
    });
    await daemon.ready;
    const clients = createKernelTestClients(daemon, {
      extraRpcPlanes: createTestExtraRpcPlanes({ pickDirectory: async () => pickedDir }),
    });
    const transport = createLocalShapeTransport(daemon.laneHub);
    const projectsShape = new LiveShape<string, ProjectRow>("projects", {}, "projectId", undefined, transport, {
      onDelta: () => undefined,
    });
    const scmShape = new LiveShape<string, ScmResourceRow>("scm_resources", {}, "id", undefined, transport, {
      onDelta: () => undefined,
    });
    await Promise.all([projectsShape.ready(), scmShape.ready()]);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const href = input instanceof Request ? input.url : String(input);
      if (href.startsWith("https://registry.modelcontextprotocol.io/")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "io.sentry/sentry-mcp",
                  title: "Sentry",
                  description: "Sentry MCP server",
                  remotes: [{ type: "streamable-http", url: "https://mcp.sentry.dev/mcp" }],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    onTestFinished(async () => {
      globalThis.fetch = originalFetch;
      if (prevHome === undefined) delete process.env.INHUMAN_HOME;
      else process.env.INHUMAN_HOME = prevHome;
      projectsShape.dispose();
      scmShape.dispose();
      clients.dispose();
      await daemon[Symbol.asyncDispose]();
    });

    // 1. control.projects.{create, patch, setClassMode, delete} + Electric projects lane
    const { projectId } = await clients.control.projects.create({
      kind: "local",
      workspacePath: workspace,
      title: "Action Project",
      enabledPlugins: ["ping-plugin"],
    });
    await when(() => projectsShape.has(projectId), { timeout: TIMEOUT });
    expect(projectsShape.get(projectId)).toMatchObject({
      projectId,
      title: "Action Project",
      kind: "local",
    });

    await expect(
      clients.control.projects.patch({
        projectId,
        title: "Renamed Project",
        defaultPermissionMode: "auto",
        defaultModel: "gpt-test",
      }),
    ).resolves.toEqual({ ok: true });
    await when(() => projectsShape.get(projectId)?.title === "Renamed Project", { timeout: TIMEOUT });
    expect(projectsShape.get(projectId)).toMatchObject({
      defaultPermissionMode: "auto",
    });

    await expect(
      clients.control.projects.setClassMode({ projectId, classId: "exec-unknown", mode: "always" }),
    ).resolves.toEqual({ effectiveMode: "always" });

    // 2. control.skills.* and control.projects.skills.* + Electric scm_resources lane
    const homeSkill = await clients.control.skills.upsert({
      name: "home-tip",
      description: "Home skill",
      body: "Follow home rules.",
    });
    const projSkill = await clients.control.projects.skills.upsert({
      projectId,
      name: "proj-tip",
      description: "Project skill",
      body: "Follow project rules.",
    });
    await when(() => scmShape.has(homeSkill.skillId) && scmShape.has(projSkill.skillId), { timeout: TIMEOUT });
    expect(scmShape.get(homeSkill.skillId)).toMatchObject({ scope: "kernel", kind: "skill", name: "home-tip" });
    expect(scmShape.get(projSkill.skillId)).toMatchObject({ scope: "project", kind: "skill", name: "proj-tip" });

    await expect(clients.control.skills.delete({ name: "home-tip" })).resolves.toEqual({ deleted: true });
    await expect(clients.control.projects.skills.delete({ projectId, name: "proj-tip" })).resolves.toEqual({
      deleted: true,
    });
    await when(() => !scmShape.has(homeSkill.skillId) && !scmShape.has(projSkill.skillId), { timeout: TIMEOUT });

    // 3. control.bots.* and control.projects.bots.*
    await expect(
      clients.control.bots.upsert({
        name: "reviewer",
        description: "Global reviewer",
        instructions: "Review carefully.",
        recipeScope: "global",
        tools: ["read_file"],
        skills: [],
        keepAlive: false,
      }),
    ).resolves.toEqual({ botId: expect.any(String) });
    await when(() => daemon.doc.root.bots.reviewer?.description === "Global reviewer", { timeout: TIMEOUT });
    await expect(
      clients.control.projects.bots.upsert({
        projectId,
        name: "local-helper",
        description: "Project helper",
        instructions: "Help locally.",
        recipeScope: "project",
        tools: [],
        skills: [],
        keepAlive: false,
      }),
    ).resolves.toEqual({ botId: expect.any(String) });
    const projDaemon = daemon.project(workspace);
    await projDaemon.ready;
    await when(() => projDaemon.root.bots["local-helper"]?.description === "Project helper", { timeout: TIMEOUT });
    await expect(clients.control.bots.delete({ name: "reviewer" })).resolves.toEqual({ deleted: true });
    await expect(clients.control.projects.bots.delete({ projectId, name: "local-helper" })).resolves.toEqual({
      deleted: true,
    });

    // 4. control.plugins.invoke + control.projects.plugins.invoke + local.plugins.{install, remove}
    await expect(
      clients.control.plugins.invoke({ plugin: "ping-plugin", action: "echo", input: { msg: "hi-global" } }),
    ).resolves.toEqual({ ok: true, value: { msg: "hi-global", scope: "global", projectId: "" } });
    await expect(
      clients.control.projects.plugins.invoke({
        projectId,
        plugin: "ping-plugin",
        action: "echo",
        input: { msg: "hi-proj" },
      }),
    ).resolves.toEqual({ ok: true, value: { msg: "hi-proj", scope: "project", projectId } });

    // Empty install spec fails validation immediately (no UI park)
    const emptyInstall = await clients.local.plugins.install({ spec: "   " }).catch((error: unknown) => error);
    expect(isRpcContractError(emptyInstall)).toBe(true);
    expect(emptyInstall).toMatchObject({ code: "BAD_REQUEST" });

    const installed = await clients.local.plugins.install({ spec: pathToFileURL(TASKS_PLUGIN_ROOT).href });
    expect(installed).toEqual({ plugin: "tasks", npmName: "@inhuman.tools/plugin-tasks" });
    await expect(clients.control.plugins.patch({ plugin: "tasks", enabled: false })).resolves.toEqual({ ok: true });
    expect(daemon.doc.root.plugins.tasks?.enabled).toBe(false);
    // remove completes directly without any UI confirmation park
    await expect(clients.local.plugins.remove({ plugin: "tasks" })).resolves.toEqual({ removed: true });
    expect(daemon.doc.root.plugins.tasks).toBeUndefined();
    const missingRemove = await clients.local.plugins.remove({ plugin: "tasks" }).catch((error: unknown) => error);
    expect(isRpcContractError(missingRemove)).toBe(true);
    expect(missingRemove).toMatchObject({ code: "NOT_FOUND" });

    // 5. local.filesystem.pickDirectory + control.registries.searchMcp
    await expect(clients.local.filesystem.pickDirectory({})).resolves.toEqual({ picked: true, path: pickedDir });
    await expect(clients.control.registries.searchMcp({ query: "sentry", limit: 5 })).resolves.toEqual({
      servers: [
        {
          name: "io.sentry/sentry-mcp",
          title: "Sentry",
          description: "Sentry MCP server",
          install: "https://mcp.sentry.dev/mcp",
        },
      ],
    });

    // 6. control.projects.delete removes directly (no confirm park) and updates Electric projects lane
    await expect(clients.control.projects.delete({ projectId })).resolves.toEqual({ deleted: true });
    await expect(clients.control.projects.delete({ projectId })).resolves.toEqual({ deleted: false });
    await when(() => !projectsShape.has(projectId), { timeout: TIMEOUT });
  }, 60_000);

  describe("OIDC login", () => {
    it("parked Grok create flow does not block control.kernel.patchConfig", async () => {
      const root = await mkdtemp(join(tmpdir(), "harness-act-grok-park-"));
      const daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      onTestFinished(async () => {
        clients.dispose();
        await daemon[Symbol.asyncDispose]();
      });

      const park = await clients.control.connections.create({ source: { kind: "driver", driver: "grok" } });
      expect(park.status).toBe("needs_input");
      if (park.status !== "needs_input") throw new Error("expected needs_input");
      const continued = await Promise.race([
        clients.control.kernel.patchConfig({ hideFloorTools: true }),
        new Promise((resolve) => {
          setTimeout(() => resolve({ ok: false, blocked: true }), 500);
        }),
      ]);
      const cancelled = await clients.flow.submit({ flowId: park.flowId, answer: { kind: "dismiss" } });
      const afterCancel = await clients.control.kernel.patchConfig({ hideFloorTools: false });
      expect({ status: park.status, continued, cancelled, afterCancel }).toEqual({
        status: "needs_input",
        continued: { ok: true },
        cancelled: { status: "cancelled" },
        afterCancel: { ok: true },
      });
    });
  });

  it.each(["settings edited", "connection replaced"] as const)(
    "re-login rejects stale identity when %s while its key prompt is pending",
    async (change) => {
      const root = await mkdtemp(join(tmpdir(), "harness-act-login-race-"));
      const daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      onTestFinished(async () => {
        clients.dispose();
        await daemon[Symbol.asyncDispose]();
      });

      const adopted = await clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Existing",
        settings: { baseUrl: "https://old.example.test/v1" },
        secrets: { apiKey: "old-key" },
      });
      if (adopted.status !== "done") throw new Error("expected done");
      const connectionId = adopted.result.connectionId;

      const login = await clients.control.connections.startAuth({ connectionId });
      if (login.status !== "needs_input") throw new Error("expected needs_input");

      if (change === "settings edited") {
        await clients.control.connections.patch({
          connectionId,
          settings: { baseUrl: "https://new.example.test/v1" },
        });
      } else {
        await clients.control.connections.delete({ connectionId });
        const replacement = await clients.control.connections.create({
          source: { kind: "driver", driver: "openai-compat" },
          name: "Existing",
          settings: { baseUrl: "https://old.example.test/v1" },
          secrets: { apiKey: "other-key" },
        });
        expect(replacement).toEqual(adopted);
      }
      const beforeSecrets = await readJson(join(root, "secrets.json"));
      await expect(
        clients.flow.submit({ flowId: login.flowId, answer: { kind: "text", input: "replacement-key" } }),
      ).rejects.toThrow("Connection changed during sign-in. Try again.");
      expect({
        endpoint: (await configOf(root)).connections[connectionId]?.settings?.baseUrl,
        secrets: await readJson(join(root, "secrets.json")),
      }).toEqual({
        endpoint: change === "settings edited" ? "https://new.example.test/v1" : "https://old.example.test/v1",
        secrets: beforeSecrets,
      });
    },
  );

  it("a superseded sign-in form cannot replace credentials from the newer ceremony", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: "m1" }] }), { headers: { "content-type": "application/json" } });
    try {
      const root = await mkdtemp(join(tmpdir(), "harness-login-order-"));
      await using daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      onTestFinished(() => clients.dispose());

      const adopted = await clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Existing",
        settings: { baseUrl: "https://login.example.test/v1" },
        secrets: { apiKey: "old-key" },
      });
      if (adopted.status !== "done") throw new Error("expected done");
      const connectionId = adopted.result.connectionId;

      const older = await clients.control.connections.startAuth({ connectionId });
      const newer = await clients.control.connections.startAuth({ connectionId });
      if (older.status !== "needs_input" || newer.status !== "needs_input") {
        throw new Error("expected needs_input");
      }
      expect(
        await clients.flow.submit({ flowId: newer.flowId, answer: { kind: "text", input: "newest-key" } }),
      ).toEqual({ status: "done", result: { authenticated: true } });
      const newest = await readJson(join(root, "secrets.json"));
      await expect(
        clients.flow.submit({ flowId: older.flowId, answer: { kind: "text", input: "obsolete-key" } }),
      ).rejects.toThrow("A newer sign-in attempt replaced this one. Try again.");
      expect(await readJson(join(root, "secrets.json"))).toEqual(newest);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("explicit local sign-in asks for a replacement key, preserves cancellation, and reprobes with the new credential", async () => {
    const server = createServer((req, res) => {
      const authenticated = req.headers.authorization === "Bearer replacement-key";
      res.writeHead(authenticated ? 200 : 401, { "content-type": "application/json" });
      res.end(
        JSON.stringify(authenticated ? { data: [{ id: "local-model" }] } : { error: { message: "API key required" } }),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address == null || typeof address === "string") throw new TypeError("owned server has no port");
    try {
      const root = await mkdtemp(join(tmpdir(), "harness-local-login-"));
      await using daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      onTestFinished(() => clients.dispose());

      const adopted = await clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Local",
        settings: { baseUrl: `http://127.0.0.1:${address.port}/v1` },
        secrets: { apiKey: "old-key" },
      });
      if (adopted.status !== "done") throw new Error("expected done");
      const connectionId = adopted.result.connectionId;

      const before = await readJson(join(root, "secrets.json"));
      const cancelled = await clients.control.connections.startAuth({ connectionId });
      if (cancelled.status !== "needs_input") throw new Error("expected needs_input");
      expect(await clients.flow.submit({ flowId: cancelled.flowId, answer: { kind: "dismiss" } })).toEqual({
        status: "cancelled",
      });
      expect(await readJson(join(root, "secrets.json"))).toEqual(before);

      const login = await clients.control.connections.startAuth({ connectionId });
      if (login.status !== "needs_input") throw new Error("expected needs_input");
      const result = await clients.flow.submit({
        flowId: login.flowId,
        answer: { kind: "text", input: "replacement-key" },
      });
      const storedSecrets = (await readJson(join(root, "secrets.json"))) as {
        connections?: Record<string, unknown>;
      };
      expect({
        result,
        secret: storedSecrets.connections?.[connectionId],
        connectionSecretKeys: Object.keys(storedSecrets.connections ?? {}).filter((key) => key !== "remote:machine"),
        models: daemon.doc.root.connections[connectionId]?.live.models,
        configuration: (await configOf(root)).connections[connectionId]?.settings,
      }).toEqual({
        result: { status: "done", result: { authenticated: true } },
        secret: { apiKey: "replacement-key" },
        connectionSecretKeys: [connectionId],
        models: ["local-model"],
        configuration: { baseUrl: `http://127.0.0.1:${address.port}/v1` },
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(["settings edited", "connection replaced", "newer login"] as const)(
    "MCP login rejects a stale OAuth callback after %s",
    async (change) => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
        if (url === "https://mcp.example.test/mcp")
          return new Response("unauthorized", {
            status: 401,
            headers: { "www-authenticate": 'Bearer resource_metadata="https://auth.example.test/protected"' },
          });
        if (url === "https://auth.example.test/protected")
          return json({ authorization_servers: ["https://auth.example.test"] });
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server")
          return json({
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            registration_endpoint: "https://auth.example.test/register",
          });
        if (url === "https://auth.example.test/register") return json({ client_id: "owned-client" });
        throw new Error(`Unexpected OAuth request: ${url}`);
      };
      try {
        const root = await mkdtemp(join(tmpdir(), "harness-mcp-login-order-"));
        await using daemon = new KernelDaemon(root);
        await daemon.ready;
        const clients = createKernelTestClients(daemon);
        onTestFinished(() => clients.dispose());

        const adopt = () =>
          clients.control.connections.create({
            source: { kind: "driver", driver: "mcp-http" },
            name: "Existing",
            settings: { url: "https://mcp.example.test/mcp" },
          });
        const adopted = await adopt();
        if (adopted.status !== "done") throw new Error("expected done");
        const connectionId = adopted.result.connectionId;

        const cancelled = await clients.control.connections.startAuth({ connectionId });
        if (cancelled.status !== "needs_input") throw new Error("expected needs_input");
        expect(await clients.flow.submit({ flowId: cancelled.flowId, answer: { kind: "dismiss" } })).toEqual({
          status: "cancelled",
        });
        const afterCancelSecrets = existsSync(join(root, "secrets.json"))
          ? (((await readJson(join(root, "secrets.json"))) as { connections?: Record<string, unknown> }).connections ??
            {})
          : {};
        expect(afterCancelSecrets).not.toHaveProperty(connectionId);

        const stale = await clients.control.connections.startAuth({ connectionId });
        if (stale.status !== "needs_input") throw new Error("expected needs_input");
        if (change === "settings edited")
          await clients.control.connections.patch({
            connectionId,
            settings: { url: "https://replacement.example.test/mcp" },
          });
        else if (change === "connection replaced") {
          await clients.control.connections.delete({ connectionId });
          expect(await adopt()).toEqual(adopted);
        } else {
          const newer = await clients.control.connections.startAuth({ connectionId });
          if (newer.status !== "needs_input") throw new Error("expected needs_input");
          expect(
            await clients.flow.submit({ flowId: newer.flowId, answer: { kind: "text", input: "newest-token" } }),
          ).toEqual({ status: "done", result: { authenticated: true } });
        }
        const beforeConfig = await connectionsOf(root);
        const beforeSecrets = existsSync(join(root, "secrets.json"))
          ? await readJson(join(root, "secrets.json"))
          : null;
        await expect(
          clients.flow.submit({ flowId: stale.flowId, answer: { kind: "text", input: "obsolete-token" } }),
        ).rejects.toThrow(
          change === "newer login"
            ? "A newer sign-in attempt replaced this one. Try again."
            : "Connection changed during sign-in. Try again.",
        );
        expect({
          connections: await connectionsOf(root),
          secrets: existsSync(join(root, "secrets.json")) ? await readJson(join(root, "secrets.json")) : null,
        }).toEqual({ connections: beforeConfig, secrets: beforeSecrets });
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  describe("mcp adopt", () => {
    it("flowStore disposal aborts hung OAuth probe without blocking concurrent RPCs and does not stamp config", async () => {
      const originalFetch = globalThis.fetch;
      let sawSignal = false;
      globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal == null) {
            reject(new Error("mcp adopt fetch missing AbortSignal"));
            return;
          }
          sawSignal = true;
          if (signal.aborted) {
            reject(new DOMException("aborted", "AbortError"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        })) as typeof fetch;
      const root = await mkdtemp(join(tmpdir(), "harness-act-mcp-abort-"));
      const daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon, { extraRpcPlanes: createTestExtraRpcPlanes() });
      onTestFinished(async () => {
        clients.dispose();
        await daemon[Symbol.asyncDispose]();
      });
      const before = await connectionsOf(root);
      try {
        const adopt = clients.control.connections.create({
          source: { kind: "mcp", input: "https://mcp.example.test/mcp" },
        });
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (sawSignal) {
              clearInterval(timer);
              resolve();
            }
          }, 10);
          setTimeout(() => {
            clearInterval(timer);
            resolve();
          }, 2000);
        });
        expect(sawSignal).toBe(true);
        const continued = await Promise.race([
          clients.control.kernel.patchConfig({ hideFloorTools: true }),
          new Promise((resolve) => {
            setTimeout(() => resolve({ ok: false, blocked: true }), 500);
          }),
        ]);
        clients.dispose();
        expect({ continued, adopt: await adopt, connections: await connectionsOf(root) }).toEqual({
          continued: { ok: true },
          adopt: { status: "cancelled" },
          connections: before,
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("OIDC login", () => {
    it("flow.cancel while waiting for the browser aborts the adopt and frees the callback", async () => {
      const root = await mkdtemp(join(tmpdir(), "harness-act-cancel-"));
      const daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      onTestFinished(async () => {
        clients.dispose();
        await daemon[Symbol.asyncDispose]();
      });

      const park = await clients.control.connections.create({ source: { kind: "driver", driver: "grok" } });
      if (park.status !== "needs_input") throw new Error("expected needs_input");
      const callback = callbackOf(parkedUrl(park.step));
      const inflight = clients.flow.submit({
        flowId: park.flowId,
        answer: { kind: "opened", url: "https://x" },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      const cancelled = await clients.flow.cancel({ flowId: park.flowId });
      expect({ cancelled, inflight: await inflight }).toEqual({
        cancelled: { cancelled: true },
        inflight: { status: "cancelled" },
      });
      await expect(fetch(callback)).rejects.toThrow();
      expect(Object.keys(await connectionsOf(root))).toEqual([]);
    });

    it("Nous Portal adopt parks device-code URL then stores OAuth tokens", async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const href = String(url);
        if (href.endsWith("/api/oauth/device/code")) {
          const body = new URLSearchParams(String(init?.body));
          expect({ client: body.get("client_id"), scope: body.get("scope") }).toEqual({
            client: "hermes-cli",
            scope: "inference:invoke",
          });
          return new Response(
            JSON.stringify({
              device_code: "dev-1",
              user_code: "ABCD-EFGH",
              verification_uri: "https://portal.nousresearch.com/manage-subscription",
              verification_uri_complete: "https://portal.nousresearch.com/manage-subscription?user_code=ABCD-EFGH",
              expires_in: 600,
              interval: 0,
            }),
            { status: 200 },
          );
        }
        if (href.endsWith("/api/oauth/token")) {
          const body = new URLSearchParams(String(init?.body));
          expect({
            grant: body.get("grant_type"),
            device: body.get("device_code"),
            client: body.get("client_id"),
          }).toEqual({
            grant: "urn:ietf:params:oauth:grant-type:device_code",
            device: "dev-1",
            client: "hermes-cli",
          });
          return new Response(JSON.stringify({ access_token: "nous-at", refresh_token: "nous-rt", expires_in: 3600 }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;
      try {
        const root = await mkdtemp(join(tmpdir(), "harness-act-nous-"));
        const daemon = new KernelDaemon(root);
        await daemon.ready;
        const clients = createKernelTestClients(daemon);
        onTestFinished(async () => {
          clients.dispose();
          await daemon[Symbol.asyncDispose]();
        });

        const park = await clients.control.connections.create({ source: { kind: "driver", driver: "nous" } });
        expect(park).toMatchObject({ status: "needs_input", flowId: expect.any(String) });
        if (park.status !== "needs_input") throw new Error("expected needs_input");
        const url = parkedUrl(park.step);
        expect({ hostname: url.hostname, pathname: url.pathname, user: url.searchParams.get("user_code") }).toEqual({
          hostname: "portal.nousresearch.com",
          pathname: "/manage-subscription",
          user: "ABCD-EFGH",
        });
        expect(await connectionsOf(root)).toEqual({});

        const adopted = await clients.flow.submit({
          flowId: park.flowId,
          answer: { kind: "text", input: "" },
        });
        expect(adopted).toEqual({ status: "done", result: { connectionId: "nous-portal" } });
        const file = await configOf(root);
        expect(file.connections["nous-portal"]).toMatchObject({
          driver: "nous",
          name: "Nous Portal",
          settings: { baseUrl: "https://inference-api.nousresearch.com/v1" },
        });
        expect(file.connections["nous-portal"]).not.toHaveProperty("secrets");
        expect(await readJson(join(root, "secrets.json"))).toMatchObject({
          connections: {
            "nous-portal": {
              apiKey: "nous-at",
              refreshToken: "nous-rt",
              expiresAt: expect.stringMatching(/^\d{4}-/),
            },
          },
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("OIDC login: PKCE dialect and token exchange via driveFlow", async () => {
      const payload = Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }),
      ).toString("base64url");
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("/auth/keys")) {
          const body = JSON.parse(String(init?.body)) as { code?: string; code_verifier?: string };
          expect({ code: body.code, verifier: (body.code_verifier ?? "").length > 0 }).toEqual({
            code: "or-auth-code",
            verifier: true,
          });
          return new Response(JSON.stringify({ key: "sk-or-exchanged" }), { status: 200 });
        }
        if (href === GrokDriverConnection.oidcProfile.tokenUrl) {
          const body = new URLSearchParams(String(init?.body));
          expect({
            grant_type: body.get("grant_type"),
            code: body.get("code"),
            redirect_uri: body.get("redirect_uri"),
            verifier: (body.get("code_verifier") ?? "").length > 0,
          }).toEqual({
            grant_type: "authorization_code",
            code: "grok-auth-code",
            redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/),
            verifier: true,
          });
          return new Response(JSON.stringify({ access_token: "grok-at", refresh_token: "grok-rt", expires_in: 3600 }), {
            status: 200,
          });
        }
        if (href === ChatGptDriverConnection.oidcProfile.tokenUrl) {
          return new Response(
            JSON.stringify({
              access_token: "codex-at",
              refresh_token: "codex-rt",
              expires_in: 3600,
              id_token: `hdr.${payload}.sig`,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as typeof fetch;

      const root = await mkdtemp(join(tmpdir(), "harness-act-oidc-"));
      const daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      onTestFinished(async () => {
        clients.dispose();
        await daemon[Symbol.asyncDispose]();
      });
      try {
        const missingAuthErr = await clients.control.connections
          .startAuth({ connectionId: "missing" })
          .catch((error: unknown) => error);
        expect(isRpcContractError(missingAuthErr)).toBe(true);
        expect(missingAuthErr).toMatchObject({ code: "NOT_FOUND" });

        for (const row of EXCHANGE) {
          const answerForStep = async (step: FlowStep) => {
            const url = parkedUrl(step);
            expect({
              hostname: url.hostname,
              pathname: url.pathname,
              redirect_uri: url.searchParams.get("redirect_uri"),
              callback_url: url.searchParams.get("callback_url"),
              method: url.searchParams.get("code_challenge_method"),
            }).toEqual(row.dialect);
            return row.code === undefined
              ? row.paste
              : await hitCallback(step, { code: row.code, state: url.searchParams.get("state") ?? "" }, originalFetch);
          };

          const adopted = await clients.driveFlow(
            await clients.control.connections.create({ source: { kind: "driver", driver: row.driver } }),
            answerForStep,
          );
          expect(adopted).toEqual({ status: "done", result: { connectionId: row.id } });
          const file = await configOf(root);
          expect(file.connections[row.id]).toMatchObject(row.config);
          expect(file.connections[row.id]).not.toHaveProperty("secrets");
          expect(await readJson(join(root, "secrets.json"))).toMatchObject({
            connections: { [row.id]: row.secrets },
          });
          const beforeLogin = await configOf(root);
          const beforeSecrets = await readJson(join(root, "secrets.json"));

          const cancelled = await clients.control.connections.startAuth({ connectionId: row.id });
          if (cancelled.status !== "needs_input") throw new Error("expected needs_input");
          expect(await clients.flow.submit({ flowId: cancelled.flowId, answer: { kind: "dismiss" } })).toEqual({
            status: "cancelled",
          });
          expect(await configOf(root)).toEqual(beforeLogin);
          expect(await readJson(join(root, "secrets.json"))).toEqual(beforeSecrets);

          const relogin = await clients.driveFlow(
            await clients.control.connections.startAuth({ connectionId: row.id }),
            answerForStep,
          );
          expect(relogin).toEqual({ status: "done", result: { authenticated: true } });
          expect(await configOf(root)).toEqual(beforeLogin);
          expect(await readJson(join(root, "secrets.json"))).toMatchObject({ connections: { [row.id]: row.secrets } });
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});

const EXCHANGE = [
  {
    driver: "openrouter",
    id: "openrouter",
    paste: { kind: "text" as const, input: "or-auth-code" },
    code: undefined,
    dialect: {
      hostname: "openrouter.ai",
      pathname: "/auth",
      redirect_uri: null,
      callback_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/),
      method: "S256",
    },
    config: { driver: "openrouter", settings: { baseUrl: "https://openrouter.ai/api/v1" } },
    secrets: { apiKey: "sk-or-exchanged" },
  },
  {
    driver: "grok",
    id: "grok",
    code: "grok-auth-code",
    dialect: {
      hostname: "auth.x.ai",
      pathname: "/oauth2/authorize",
      redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/),
      callback_url: null,
      method: "S256",
    },
    config: { driver: "grok", settings: { baseUrl: "https://cli-chat-proxy.grok.com/v1" } },
    secrets: {
      apiKey: "grok-at",
      refreshToken: "grok-rt",
      expiresAt: expect.stringMatching(/^\d{4}-/),
    },
  },
  {
    driver: "chatgpt",
    id: "chatgpt",
    code: "chatgpt-auth-code",
    dialect: {
      hostname: "auth.openai.com",
      pathname: "/oauth/authorize",
      redirect_uri: "http://localhost:1455/auth/callback",
      callback_url: null,
      method: "S256",
    },
    config: { driver: "chatgpt", settings: { baseUrl: "https://chatgpt.com/backend-api/codex" } },
    secrets: { apiKey: "codex-at", refreshToken: "codex-rt", accountId: "acct-1" },
  },
] as const;

type ConfigFile = {
  connections: Record<string, { driver?: string; name?: string; settings?: Record<string, unknown> }>;
  authorization?: unknown;
};

async function configOf(root: string): Promise<ConfigFile> {
  return (await readJson(join(root, "config.json"))) as ConfigFile;
}

async function connectionsOf(root: string): Promise<ConfigFile["connections"]> {
  return (await configOf(root)).connections;
}
