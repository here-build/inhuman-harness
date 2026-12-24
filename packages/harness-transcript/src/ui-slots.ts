import { uiNodeSchema, type SlotId, type UiSlotRow } from "@inhuman.tools/harness-contract";
import { validateUiSlot, type UiNode } from "@inhuman.tools/harness-core";

export const UI_SLOT_MAX_DEPTH = 8;
export const UI_SLOT_MAX_NODES = 128;

export interface ValidatedUiSlot {
  readonly id: string;
  readonly slotId: SlotId;
  readonly ownerId: string;
  readonly revision: number;
  readonly node: UiNode;
}

/**
 * Filter, parse, validate, and deterministically sort durable `ui_slots` rows for one slot.
 * Fail-closed: malformed JSON, schema violations, `empty` nodes, and WASM budget/target failures are dropped without throwing.
 */
export function parseUiSlots(rows: readonly UiSlotRow[] | undefined, slotId: SlotId): ValidatedUiSlot[] {
  if (rows == null || rows.length === 0) return [];
  const valid: ValidatedUiSlot[] = [];
  for (const row of rows) {
    if (row.slotId !== slotId) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(row.nodeJson);
    } catch {
      continue;
    }
    const parsed = uiNodeSchema.safeParse(raw);
    if (!parsed.success || parsed.data.type === "empty") continue;
    try {
      const validation = validateUiSlot({
        slot: row.slotId,
        node: parsed.data,
        maxDepth: UI_SLOT_MAX_DEPTH,
        maxNodes: UI_SLOT_MAX_NODES,
      });
      if (!validation.ok) continue;
    } catch {
      continue;
    }
    valid.push({
      id: row.id,
      slotId: row.slotId,
      ownerId: row.ownerId,
      revision: row.revision,
      node: parsed.data,
    });
  }
  valid.sort((a, b) => a.ownerId.localeCompare(b.ownerId) || a.id.localeCompare(b.id));
  return valid;
}
