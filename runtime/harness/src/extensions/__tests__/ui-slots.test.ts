import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { uiNodeSchema } from "@inhuman.tools/harness-contract/schema";
import { validateUiSlot } from "@inhuman.tools/harness-core";
import { describe, expect, it } from "vitest";

import { BehaviorKernel, loadProgram } from "../index.js";

const PLUGINS = fileURLToPath(new URL("../../../../../plugins", import.meta.url));
const TASKS_ROOT = join(PLUGINS, "inhuman-plugin-tasks");
const GOAL_ROOT = join(PLUGINS, "inhuman-plugin-goal");

function loadState(source: string, filename = "/virtual/session.scm") {
  return loadProgram({
    agentId: "test-agent",
    source,
    filename,
    revision: "rev-1",
    root: "/virtual",
    read: () => {
      throw new Error("missing module");
    },
    kind: "state",
  });
}

describe("define/ui-slot", () => {
  it("registers positional, :handler, and :render forms in state and behavior modules", async () => {
    const stateReg = await loadState(`
      (define/reducer
        :initial (lambda () (dict :count 0))
        :reduce (lambda (s a) s))
      (define/ui-slot 'turn_progress (lambda (state) (dict :type "text" :content "pos")))
      (define/ui-slot 'statusline_left :handler (lambda (state) (dict :type "badge" :label "hl")))
      (define/ui-slot "statusline_right" :render (lambda (state) (dict :type "text" :content "rn")))
    `);
    expect([...stateReg.uiSlots.keys()]).toEqual(["turn_progress", "statusline_left", "statusline_right"]);

    const behaviorReg = await loadProgram({
      agentId: "test-behavior",
      source: `(define/ui-slot 'session_header :render (lambda (state) (dict :type "badge" :label "hdr")))`,
      filename: "/virtual/foreground.scm",
      revision: "rev-1",
      root: "/virtual",
      read: () => {
        throw new Error("missing module");
      },
      kind: "behavior",
    });
    expect([...behaviorReg.uiSlots.keys()]).toEqual(["session_header"]);
  });

  it("rejects unknown slot ids, duplicates, conflicting handlers, and callback-time registration", async () => {
    await expect(
      loadState(`
        (define/reducer :initial (lambda () (dict)) :reduce (lambda (s a) s))
        (define/ui-slot 'not_a_real_slot (lambda (s) (dict :type "empty")))
      `),
    ).rejects.toThrow(/unknown ui-slot/);

    await expect(
      loadState(`
        (define/reducer :initial (lambda () (dict)) :reduce (lambda (s a) s))
        (define/ui-slot 'turn_progress (lambda (s) (dict :type "empty")))
        (define/ui-slot 'turn_progress (lambda (s) (dict :type "text" :content "dup")))
      `),
    ).rejects.toThrow(/duplicate ui-slot/);

    await expect(
      loadState(`
        (define/reducer :initial (lambda () (dict)) :reduce (lambda (s a) s))
        (define/ui-slot 'turn_progress :render (lambda (s) (dict :type "empty")) :handler (lambda (s) (dict :type "empty")))
      `),
    ).rejects.toThrow(/not both/);

    await expect(
      loadState(`
        (define/reducer :initial (lambda () (dict)) :reduce (lambda (s a) s))
        (define/ui-slot 'turn_progress (lambda (s) (dict :type "empty")) :handler (lambda (s) (dict :type "empty")))
      `),
    ).rejects.toThrow(/not both/);

    const reg = await loadState(`
      (define/reducer
        :initial (lambda () (dict :n 0))
        :reduce (lambda (s a) s))
      (define/ui-slot 'turn_progress
        (lambda (state)
          (define/ui-slot 'session_header (lambda (s) (dict :type "empty")))
          (dict :type "text" :content "ok")))
    `);
    expect(reg.uiSlots.size).toBe(1);
    const kernel = new BehaviorKernel({ packages: () => [] });
    const ownerId = kernel.directory.ownerId("bad-reg", "session", "s1", "state");
    kernel.directory.open(ownerId, "session", "abi", reg.reducer!, reg.methods, reg.uiSlots);
    const projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(projected.entries).toEqual([]);
    expect(projected.diagnostics).toEqual([
      expect.objectContaining({
        ownerId: "bad-reg",
        slotId: "turn_progress",
        error: expect.stringMatching(/callback-time registration/),
      }),
    ]);
  });

  it("enforces pure mode and drops invalid schema or validateUiSlot budget violations without crashing", async () => {
    const pureReg = await loadState(`
      (define/reducer
        :initial (lambda () (dict :n 0))
        :reduce (lambda (s a) (dict :n (+ (:n s) 1))))
      (define/ui-slot 'turn_progress
        (lambda (state)
          (state/propose (dict :type "inc"))
          (dict :type "text" :content "should-not-publish")))
      (define/ui-slot 'statusline_left
        (lambda (state)
          (dict :type "unknown_kind")))
      (define/ui-slot 'statusline_right
        (lambda (state)
          (dict :type "action" :label "Run" :target (dict :type "plugin_invoke" :plugin "" :action "go"))))
      (define/ui-slot 'session_header
        (lambda (state)
          (let loop ((depth 0) (node (dict :type "text" :content "leaf")))
            (if (>= depth 9)
                node
                (loop (+ depth 1) (dict :type "stack" :direction "vertical" :children (list node)))))))
      (define/ui-slot 'sidebar_panel
        (lambda (state)
          (let loop ((n 0) (items '()))
            (if (>= n 130)
                (dict :type "list" :items items)
                (loop (+ n 1) (append items (list (dict :type "text" :content "x"))))))))
      (define/ui-slot 'composer_cover
        (lambda (state) #f))
      (define/ui-slot 'approval_card
        (lambda (state) (dict)))
      (define/ui-slot 'transcript_inline
        (lambda (state) (dict :type "text" :content "healthy")))
    `);

    const kernel = new BehaviorKernel({ packages: () => [] });
    const ownerId = kernel.directory.ownerId("mixed", "session", "s1", "state");
    const owner = kernel.directory.open(ownerId, "session", "abi", pureReg.reducer!, pureReg.methods, pureReg.uiSlots);

    const projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(owner.log).toEqual([]);
    expect(projected.entries).toEqual([
      {
        ownerId: "mixed",
        slotId: "transcript_inline",
        node: { type: "text", content: "healthy" },
      },
    ]);
    expect(projected.empty).toEqual([
      { ownerId: "mixed", slotId: "composer_cover" },
      { ownerId: "mixed", slotId: "approval_card" },
    ]);
    const diagBySlot = new Map(projected.diagnostics.map((d) => [d.slotId, d.error]));
    expect(diagBySlot.get("turn_progress")).toMatch(/reducer cannot propose/);
    expect(diagBySlot.get("statusline_left")).toMatch(/invalid ui node schema/);
    expect(diagBySlot.get("statusline_right")).toMatch(/empty_action_field/);
    expect(diagBySlot.get("session_header")).toMatch(/max_depth_exceeded/);
    expect(diagBySlot.get("sidebar_panel")).toMatch(/max_nodes_exceeded/);
  });

  it("validates real tasks and goal session.scm turn_progress projections across state transitions", async () => {
    const tasksSource = readFileSync(join(TASKS_ROOT, "behavior/session.scm"), "utf8");
    const goalSource = readFileSync(join(GOAL_ROOT, "behavior/session.scm"), "utf8");
    expect(tasksSource).toContain("define/ui-slot");
    expect(goalSource).toContain("define/ui-slot");

    const kernel = new BehaviorKernel({
      packages: () => [
        { name: "tasks", root: TASKS_ROOT },
        { name: "goal", root: GOAL_ROOT },
      ],
    });
    const call = (plugin: string, method: string, args: Record<string, unknown> = {}, hostAuthority = false) =>
      kernel.callState({ plugin, scope: "session", agentId: "s1", projectId: "", method, args, hostAuthority });

    await call("tasks", "incomplete");
    await call("goal", "get");
    const initial = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(initial.diagnostics).toEqual([]);
    expect(initial.entries).toEqual([]);
    expect(initial.empty).toEqual([
      { ownerId: "tasks", slotId: "turn_progress" },
      { ownerId: "goal", slotId: "turn_progress" },
    ]);

    await call("tasks", "create", {
      "task-id": "t1",
      program: "(lambda (stamp) (stamp #t \"ok\"))",
      subject: "Build feature",
      description: "Implement UI slots",
    });
    await call("tasks", "create", {
      "task-id": "t2",
      program: "(lambda (stamp) (stamp #t \"ok\"))",
    });
    await call("tasks", "start", { "task-id": "t1" });
    await call("tasks", "after", { "task-id": "t2", after: "t1" });
    await call("tasks", "drop", { "task-id": "t2", reason: "superseded" });
    await call("goal", "set", { text: "ship step 6b", loops: 2 });

    const active = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(active.diagnostics).toEqual([]);
    for (const entry of active.entries) {
      expect(uiNodeSchema.safeParse(entry.node).success).toBe(true);
      expect(validateUiSlot({ slot: entry.slotId, node: entry.node, maxDepth: 8, maxNodes: 128 })).toEqual({
        ok: true,
      });
    }
    expect(active.entries).toEqual([
      {
        ownerId: "tasks",
        slotId: "turn_progress",
        node: {
          type: "list",
          items: [
            {
              type: "status_item",
              label: "Build feature",
              status: "active",
              detail: "Implement UI slots",
            },
            {
              type: "status_item",
              label: "t2",
              status: "dropped",
              detail: "reason: superseded; after: t1",
            },
          ],
        },
      },
      {
        ownerId: "goal",
        slotId: "turn_progress",
        node: {
          type: "status_item",
          label: "Goal",
          status: "active",
          detail: "2 loops left — ship step 6b",
        },
      },
    ]);

    await call("goal", "tick");
    let projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(projected.entries.find((e) => e.ownerId === "goal")?.node).toEqual({
      type: "status_item",
      label: "Goal",
      status: "active",
      detail: "1 loop left — ship step 6b",
    });

    await call("goal", "tick");
    projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(projected.entries.find((e) => e.ownerId === "goal")?.node).toEqual({
      type: "status_item",
      label: "Goal",
      status: "exhausted",
      detail: "0 loops left — ship step 6b",
    });

    await call("goal", "block");
    projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(projected.entries.find((e) => e.ownerId === "goal")?.node).toMatchObject({ status: "blocked" });

    await call("goal", "complete");
    projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(projected.entries.find((e) => e.ownerId === "goal")?.node).toMatchObject({ status: "completed" });

    await call("goal", "clear");
    projected = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(projected.diagnostics).toEqual([]);
    expect(projected.empty).toContainEqual({ ownerId: "goal", slotId: "turn_progress" });
  });
});
