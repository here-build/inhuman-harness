import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { prompt } from "@inhuman.tools/harness-commons";
import { uiNodeSchema, type UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import { validateUiSlot } from "@inhuman.tools/harness-core";
import { SessionSystemPrompt, SessionTurn, tapeCompletion, reactChunks } from "@inhuman.tools/harness-model";
import { mkdtemp } from "fs-extra";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { localRuntimePlugins } from "../../../__tests__/helpers/local-plugins.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../../../testkit/scripted-model.js";
import { reflectKernel } from "../../kernel/fs-reflection/reflectKernel.js";
import { KernelDaemon } from "../../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../project/ProjectDaemon.js";
import type { SessionDaemon } from "../SessionDaemon.js";

const TIMEOUT = 5_000;
const PLUGINS = fileURLToPath(new URL("../../../../../../../plugins", import.meta.url));
const TASKS_ROOT = join(PLUGINS, "inhuman-plugin-tasks");
const GOAL_ROOT = join(PLUGINS, "inhuman-plugin-goal");

async function openWithTasksAndGoal(): Promise<{
  readonly kernel: KernelDaemon;
  readonly project: ProjectDaemon;
  readonly session: SessionDaemon;
}> {
  const system = await mkdtemp(join(tmpdir(), "harness-uislots-k-"));
  const workspace = await mkdtemp(join(tmpdir(), "harness-uislots-p-"));
  const kernel = new KernelDaemon({ root: system, runtimePlugins: localRuntimePlugins() });
  await kernel.ready;
  const pkgPath = join(system, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  pkg.dependencies = { ...pkg.dependencies };
  for (const [npmName, root] of Object.entries({
    "@inhuman.tools/plugin-tasks": TASKS_ROOT,
    "@inhuman.tools/plugin-goal": GOAL_ROOT,
  })) {
    pkg.dependencies[npmName] = "0.0.0";
    const link = join(system, "node_modules", npmName);
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { recursive: true, force: true });
    symlinkSync(root, link);
  }
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  reflectKernel(system, kernel.doc.root);
  await kernel.flushPackPlugins();
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const session = await project.session("s-ui");
  onTestFinished(async () => {
    await session[Symbol.asyncDispose]();
    await project[Symbol.asyncDispose]();
    await kernel[Symbol.asyncDispose]();
  });
  await session.patchSettings({ connectionId: scriptedConnectionId(), model: "grok-4.6" });
  attachScriptedModel(kernel, session);
  return { kernel, project, session };
}

function subscribeUiSlots(kernel: KernelDaemon, sessionId: string) {
  const rows = new Map<string, UiSlotRow>();
  const deltas: Array<{ upserts: number; deletes: number }> = [];
  const unsub = kernel.laneHub.subscribe(
    {
      kind: "shape/subscribe",
      subscriptionId: `ui-${sessionId}`,
      lane: "ui_slots",
      params: { kernelId: kernel.kernelId, sessionId },
    },
    (frame) => {
      if (frame.kind !== "shape/delta") return;
      for (const row of frame.upserts) {
        const typed = row as unknown as UiSlotRow;
        rows.set(typed.id, typed);
      }
      for (const id of frame.deletes) {
        rows.delete(id);
      }
      deltas.push({ upserts: frame.upserts.length, deletes: frame.deletes.length });
    },
  );
  onTestFinished(unsub);
  return { rows, deltas, unsub };
}

function assertValidSlotRow(row: UiSlotRow): unknown {
  const node = JSON.parse(row.nodeJson) as unknown;
  const parsed = uiNodeSchema.parse(node);
  expect(validateUiSlot({ slot: row.slotId, node: parsed, maxDepth: 8, maxNodes: 128 })).toEqual({ ok: true });
  return parsed;
}

describe("SessionDaemon ui_slots LiveShape publishing", () => {
  it("authorizes ui_slots in KernelDaemon, streams tasks/goal deltas with monotonic revisions, and avoids no-op writes", async () => {
    const { kernel, session } = await openWithTasksAndGoal();
    expect(
      kernel.authorizePlaneSubscribe({
        kind: "shape/subscribe",
        subscriptionId: "ui-auth",
        lane: "ui_slots",
        params: { sessionId: "s-ui" },
      }),
    ).toEqual({
      kind: "shape/subscribe",
      subscriptionId: "ui-auth",
      lane: "ui_slots",
      params: { kernelId: kernel.kernelId, sessionId: "s-ui" },
    });
    expect(
      kernel.authorizePlaneSubscribe({
        kind: "shape/subscribe",
        subscriptionId: "ui-bad-k",
        lane: "ui_slots",
        params: { kernelId: "other-kernel", sessionId: "s-ui" },
      }),
    ).toBeNull();

    const { rows } = subscribeUiSlots(kernel, "s-ui");

    const createRes = await session.invokePluginAction({
      plugin: "tasks",
      action: "create",
      input: {
        "task-id": "t1",
        program: '(lambda (stamp) (stamp #t "ok"))',
        subject: "Wire ui_slots",
        description: "Publish declarative slots",
      },
    });
    expect(createRes).toEqual({ ok: true, value: "t1" });
    await expect.poll(() => rows.has("s-ui:turn_progress:tasks"), { timeout: TIMEOUT }).toBe(true);
    const taskRow1 = rows.get("s-ui:turn_progress:tasks")!;
    expect(taskRow1.revision).toBe(1);
    expect(assertValidSlotRow(taskRow1)).toEqual({
      type: "list",
      items: [
        {
          type: "status_item",
          label: "Wire ui_slots",
          status: "pending",
          detail: "Publish declarative slots",
        },
      ],
    });

    // Re-syncing unchanged state must not bump revision.
    await session.syncUiSlots();
    expect(rows.get("s-ui:turn_progress:tasks")?.revision).toBe(1);

    await session.invokePluginAction({
      plugin: "tasks",
      action: "start",
      input: { "task-id": "t1" },
    });
    await expect.poll(() => rows.get("s-ui:turn_progress:tasks")?.revision, { timeout: TIMEOUT }).toBe(2);
    expect(assertValidSlotRow(rows.get("s-ui:turn_progress:tasks")!)).toEqual({
      type: "list",
      items: [
        {
          type: "status_item",
          label: "Wire ui_slots",
          status: "active",
          detail: "Publish declarative slots",
        },
      ],
    });

    await session.invokePluginAction({
      plugin: "goal",
      action: "set",
      input: { text: "keep going", loops: 2 },
    });
    await expect.poll(() => rows.has("s-ui:turn_progress:goal"), { timeout: TIMEOUT }).toBe(true);
    expect(assertValidSlotRow(rows.get("s-ui:turn_progress:goal")!)).toEqual({
      type: "status_item",
      label: "Goal",
      status: "active",
      detail: "2 loops left — keep going",
    });

    await session.invokePluginAction({ plugin: "goal", action: "tick", input: {} });
    await expect.poll(() => rows.get("s-ui:turn_progress:goal")?.revision, { timeout: TIMEOUT }).toBe(2);
    expect(assertValidSlotRow(rows.get("s-ui:turn_progress:goal")!)).toEqual({
      type: "status_item",
      label: "Goal",
      status: "active",
      detail: "1 loop left — keep going",
    });

    await session.invokePluginAction({ plugin: "goal", action: "clear", input: {} });
    await expect.poll(() => rows.has("s-ui:turn_progress:goal"), { timeout: TIMEOUT }).toBe(false);
  }, 15_000);

  it("rewinding a session atomically deletes/replaces ui_slots rows without synthetic events", async () => {
    const { kernel, session } = await openWithTasksAndGoal();
    const { rows } = subscribeUiSlots(kernel, "s-ui");

    const turn1 = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`first`,
    });
    session.root.head = turn1;
    session.root.tip = turn1;
    await when(() => reactChunks(turn1).some((c) => tapeCompletion(c)?.outcome == null), { timeout: TIMEOUT });
    modelOf(session).reply({ text: "ok1" });
    await when(() => turn1.reducerExited, { timeout: TIMEOUT });

    // Record turn2 with tasks + goal committed.
    const turn2 = new SessionTurn({
      turnTail: turn1,
      prompt: prompt.user`second`,
    });
    session.root.head = turn2;
    session.root.tip = turn2;
    await when(() => reactChunks(turn2).some((c) => tapeCompletion(c)?.outcome == null), { timeout: TIMEOUT });
    await session.invokePluginAction({
      plugin: "tasks",
      action: "create",
      input: {
        "task-id": "t-rewind",
        program: '(lambda (stamp) (stamp #t "ok"))',
        subject: "Temporary task",
      },
    });
    await session.invokePluginAction({
      plugin: "goal",
      action: "set",
      input: { text: "temporary goal", loops: 1 },
    });
    modelOf(session).reply({ text: "working" });
    await when(() => reactChunks(turn2).filter((c) => tapeCompletion(c) != null).length === 2, { timeout: TIMEOUT });
    await expect
      .poll(() => rows.get("s-ui:turn_progress:goal")?.nodeJson, { timeout: TIMEOUT })
      .toContain('"exhausted"');
    modelOf(session).reply({ text: "done" });
    await when(() => turn2.reducerExited, { timeout: TIMEOUT });

    await expect.poll(() => rows.has("s-ui:turn_progress:tasks"), { timeout: TIMEOUT }).toBe(true);
    await expect.poll(() => rows.has("s-ui:turn_progress:goal"), { timeout: TIMEOUT }).toBe(true);

    // Rewinding back to turn1 must restore empty logs and atomically delete both ui_slots rows.
    await session.rewindTurn(turn1.uuid);
    await expect.poll(() => rows.has("s-ui:turn_progress:tasks"), { timeout: TIMEOUT }).toBe(false);
    await expect.poll(() => rows.has("s-ui:turn_progress:goal"), { timeout: TIMEOUT }).toBe(false);
    expect(await kernel.db.scan("ui_slots", { where: { kernelId: kernel.kernelId, sessionId: "s-ui" } })).toEqual([]);
  }, 15_000);

  it("publishes and clears statusline_left under ownerId core while keeping SessionRoot.statuslineLeft", async () => {
    const { kernel, project, session } = await openWithTasksAndGoal();
    const { rows } = subscribeUiSlots(kernel, "s-ui");

    let statusText = "main *";
    project.workspaceEnv = {
      ...project.workspaceEnv,
      runStatusline: async () => statusText,
    };
    session.requestStatusline("attach");
    await expect.poll(() => rows.has("s-ui:statusline_left:core"), { timeout: TIMEOUT }).toBe(true);
    const row = rows.get("s-ui:statusline_left:core")!;
    expect(row.ownerId).toBe("core");
    expect(row.slotId).toBe("statusline_left");
    expect(session.root.statuslineLeft).toBe("main *");
    expect(assertValidSlotRow(row)).toEqual({ type: "text", content: "main *" });

    statusText = "feature";
    session.requestStatusline("attach");
    await expect.poll(() => rows.get("s-ui:statusline_left:core")?.revision, { timeout: TIMEOUT }).toBe(2);
    expect(assertValidSlotRow(rows.get("s-ui:statusline_left:core")!)).toEqual({ type: "text", content: "feature" });

    statusText = "";
    session.requestStatusline("attach");
    await expect.poll(() => rows.has("s-ui:statusline_left:core"), { timeout: TIMEOUT }).toBe(false);
    expect(session.root.statuslineLeft).toBe("");
  }, 15_000);
});
