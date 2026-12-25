import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BehaviorKernel, Refusal } from "../../../runtime/harness/src/extensions/index.js";

const TASKS_ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAM = '(lambda (stamp) (stamp #t "ok"))';

function createTasksKernel() {
  const kernel = new BehaviorKernel({
    packages: () => [{ name: "tasks", root: TASKS_ROOT }],
  });
  const call = (method: string, args: Record<string, unknown> = {}, hostAuthority = false) =>
    kernel.callState({
      plugin: "tasks",
      scope: "session",
      agentId: "s1",
      projectId: "",
      method,
      args,
      hostAuthority,
    });
  return { kernel, call };
}

describe("@inhuman.tools/plugin-tasks DAG gating and cycle detection", () => {
  it("rejects self-cycles, direct 2-cycles, and transitive cycles in task__after while allowing valid DAG edges", async () => {
    const { call } = createTasksKernel();

    expect(await call("create", { "task-id": "a", program: EXAM, subject: "Task A" })).toBe("a");
    expect(await call("create", { "task-id": "b", program: EXAM, subject: "Task B" })).toBe("b");
    expect(await call("create", { "task-id": "c", program: EXAM, subject: "Task C" })).toBe("c");

    // Self-cycle: a -> a
    const selfCycle = await call("after", { "task-id": "a", after: "a" });
    expect(selfCycle).toBeInstanceOf(Refusal);
    expect((selfCycle as Refusal).message).toMatch(/itself/i);

    // Valid edge: b after a
    expect(await call("after", { "task-id": "b", after: "a" })).toBe("after");

    // Duplicate edge remains idempotent
    expect(await call("after", { "task-id": "b", after: "a" })).toBe("after");

    // Direct 2-cycle: a after b (when b already depends on a)
    const directCycle = await call("after", { "task-id": "a", after: "b" });
    expect(directCycle).toBeInstanceOf(Refusal);
    expect((directCycle as Refusal).message).toMatch(/cycle/i);

    // Valid chain: c after b (so c -> b -> a)
    expect(await call("after", { "task-id": "c", after: "b" })).toBe("after");

    // Transitive 3-cycle: a after c (c -> b -> a -> c)
    const transitiveCycle = await call("after", { "task-id": "a", after: "c" });
    expect(transitiveCycle).toBeInstanceOf(Refusal);
    expect((transitiveCycle as Refusal).message).toMatch(/cycle/i);

    // Diamond / redundant transitive DAG edge: c after a is acyclic and allowed
    expect(await call("after", { "task-id": "c", after: "a" })).toBe("after");
  });

  it("blocks task__start when prerequisites are not completed and lists all unfinished prerequisite IDs", async () => {
    const { call } = createTasksKernel();

    await call("create", { "task-id": "dep1", program: EXAM, subject: "Dep 1" });
    await call("create", { "task-id": "dep2", program: EXAM, subject: "Dep 2" });
    await call("create", { "task-id": "target", program: EXAM, subject: "Target" });

    await call("after", { "task-id": "target", after: "dep1" });
    await call("after", { "task-id": "target", after: "dep2" });

    // Both prerequisites are pending
    const blockedPending = await call("start", { "task-id": "target" });
    expect(blockedPending).toBeInstanceOf(Refusal);
    expect((blockedPending as Refusal).message).toBe(
      "Cannot start task target: waiting on unfinished prerequisites: dep1, dep2",
    );

    // Active prerequisite does not satisfy gating
    expect(await call("start", { "task-id": "dep1" })).toBe("started");
    const blockedActive = await call("start", { "task-id": "target" });
    expect(blockedActive).toBeInstanceOf(Refusal);
    expect((blockedActive as Refusal).message).toContain("dep1");
    expect((blockedActive as Refusal).message).toContain("dep2");

    // Dropped prerequisite does not satisfy gating (only "completed" satisfies)
    expect(await call("drop", { "task-id": "dep2", reason: "abandoned" })).toBe("dropped");
    await call("validate", { "task-id": "dep1" }, true);
    await call("verdict", { "task-id": "dep1", ok: true, comments: "done" }, true);

    const blockedDropped = await call("start", { "task-id": "target" });
    expect(blockedDropped).toBeInstanceOf(Refusal);
    expect((blockedDropped as Refusal).message).toBe(
      "Cannot start task target: waiting on unfinished prerequisites: dep2",
    );
  });

  it("unblocks task__start cleanly once prerequisites complete via validate + verdict", async () => {
    const { call } = createTasksKernel();

    await call("create", { "task-id": "prep", program: EXAM, subject: "Prepare" });
    await call("create", { "task-id": "ship", program: EXAM, subject: "Ship" });
    await call("after", { "task-id": "ship", after: "prep" });

    // Blocked initially
    expect(await call("start", { "task-id": "ship" })).toBeInstanceOf(Refusal);

    // Start prep and fail validation -> returns prep to pending -> ship still blocked
    expect(await call("start", { "task-id": "prep" })).toBe("started");
    expect(await call("validate", { "task-id": "prep" }, true)).toBe("limbo");
    expect(await call("verdict", { "task-id": "prep", ok: false, comments: "not ready" }, true)).toBe("verdict");

    const stillBlocked = await call("start", { "task-id": "ship" });
    expect(stillBlocked).toBeInstanceOf(Refusal);
    expect((stillBlocked as Refusal).message).toBe(
      "Cannot start task ship: waiting on unfinished prerequisites: prep",
    );

    // Start prep and pass validation -> prep becomes completed -> ship can now start!
    expect(await call("start", { "task-id": "prep" })).toBe("started");
    expect(await call("validate", { "task-id": "prep" }, true)).toBe("limbo");
    expect(await call("verdict", { "task-id": "prep", ok: true, comments: "verified" }, true)).toBe("verdict");

    expect(await call("start", { "task-id": "ship" })).toBe("started");
    const shipPage = (await call("page", { "task-id": "ship" })) as { entries?: Map<string, unknown> };
    expect(shipPage).toBeDefined();
  });
});
