import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { uiNodeSchema } from "../../../plane/harness-contract/src/schema/ui.js";
import { validateUiSlot } from "../../../runtime/harness-core/src/index.js";
import { BehaviorKernel } from "../../../runtime/harness/src/extensions/index.js";

const FUSION_ROOT = fileURLToPath(new URL("..", import.meta.url));

function createFusionKernel() {
  const kernel = new BehaviorKernel({
    packages: () => [{ name: "fusion", root: FUSION_ROOT }],
  });
  const call = (method: string, args: Record<string, unknown> = {}) =>
    kernel.callState({
      plugin: "fusion",
      scope: "session",
      agentId: "s1",
      projectId: "",
      method,
      args,
    });
  return { kernel, call };
}

describe("@inhuman.tools/plugin-fusion ui_slots turn_progress projection", () => {
  it("projects empty when no plan is open and valid stack/status_item/progress nodes across plan lifecycle", async () => {
    const { kernel, call } = createFusionKernel();

    // Touch state so the session owner opens
    await call("get");

    // Empty state -> { type: "empty" } (reported in projected.empty, no entries, no diagnostics)
    const initial = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(initial.diagnostics).toEqual([]);
    expect(initial.entries).toEqual([]);
    expect(initial.empty).toEqual([{ ownerId: "fusion", slotId: "turn_progress" }]);

    // Open a 3-step plan
    await call("open", { text: "Migrate auth middleware", steps: 3 });
    const active = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(active.diagnostics).toEqual([]);
    expect(active.entries).toHaveLength(1);
    const activeEntry = active.entries[0]!;
    expect(activeEntry.ownerId).toBe("fusion");
    expect(activeEntry.slotId).toBe("turn_progress");
    expect(uiNodeSchema.safeParse(activeEntry.node).success).toBe(true);
    expect(validateUiSlot({ slot: activeEntry.slotId, node: activeEntry.node, maxDepth: 8, maxNodes: 128 })).toEqual({
      ok: true,
    });
    expect(activeEntry.node).toEqual({
      type: "stack",
      direction: "vertical",
      gap: "tight",
      children: [
        {
          type: "status_item",
          label: "Plan",
          status: "active",
          detail: "3 steps left — Migrate auth middleware",
        },
        {
          type: "progress",
          label: "3 steps left",
          current: 3,
          status: "active",
        },
      ],
    });

    // Advance twice (down to 1 step left) and attach a recall hit
    await call("advance");
    await call("advance");
    await call("recall", { text: "auth: keep cookie SameSite=Lax" });
    const recalled = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(recalled.diagnostics).toEqual([]);
    const recalledEntry = recalled.entries[0]!;
    expect(uiNodeSchema.safeParse(recalledEntry.node).success).toBe(true);
    expect(
      validateUiSlot({ slot: recalledEntry.slotId, node: recalledEntry.node, maxDepth: 8, maxNodes: 128 }),
    ).toEqual({ ok: true });
    expect(recalledEntry.node).toEqual({
      type: "stack",
      direction: "vertical",
      gap: "tight",
      children: [
        {
          type: "status_item",
          label: "Plan",
          status: "active",
          detail: "1 step left — Migrate auth middleware",
        },
        {
          type: "progress",
          label: "1 step left",
          current: 1,
          status: "active",
        },
        {
          type: "key_value",
          key: "Recall",
          value: "auth: keep cookie SameSite=Lax",
          tone: "muted",
        },
      ],
    });

    // Block -> status "blocked"
    await call("block");
    const blocked = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(blocked.diagnostics).toEqual([]);
    const blockedEntry = blocked.entries[0]!;
    expect(validateUiSlot({ slot: blockedEntry.slotId, node: blockedEntry.node, maxDepth: 8, maxNodes: 128 })).toEqual({
      ok: true,
    });
    expect(blockedEntry.node).toMatchObject({
      type: "stack",
      children: expect.arrayContaining([
        expect.objectContaining({ type: "status_item", status: "blocked" }),
        expect.objectContaining({ type: "progress", status: "blocked" }),
      ]),
    });

    // Complete -> maps fusion "done" to UiStatus "completed"
    await call("complete");
    const done = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(done.diagnostics).toEqual([]);
    const doneEntry = done.entries[0]!;
    expect(validateUiSlot({ slot: doneEntry.slotId, node: doneEntry.node, maxDepth: 8, maxNodes: 128 })).toEqual({
      ok: true,
    });
    expect(doneEntry.node).toMatchObject({
      type: "stack",
      children: expect.arrayContaining([
        expect.objectContaining({
          type: "status_item",
          status: "completed",
          detail: "0 steps left — Migrate auth middleware",
        }),
        expect.objectContaining({ type: "progress", current: 0, status: "completed" }),
      ]),
    });

    // Clear -> back to empty
    await call("clear");
    const cleared = await kernel.projectUiSlots({ sessionId: "s1", onDiagnostic: () => undefined });
    expect(cleared.diagnostics).toEqual([]);
    expect(cleared.entries).toEqual([]);
    expect(cleared.empty).toEqual([{ ownerId: "fusion", slotId: "turn_progress" }]);
  });
});
