import { type UiNode, uiNodeSchema, type UiSlotRow, type UiStatus } from "@inhuman.tools/harness-contract";
import { STATUSLINE_NOTE_SEP } from "@inhuman.tools/harness-model";

const STATUS_SIGIL: Record<UiStatus, string> = {
  pending: "○",
  active: "◐",
  limbo: "?",
  completed: "✓",
  dropped: "·",
  blocked: "⊘",
  exhausted: "!",
  failed: "■",
};

/**
 * Strip control characters (replacing tab/CR/LF with spaces) so untrusted
 * plugin strings cannot smuggle ANSI escape sequences into terminal chrome.
 * Mirrors `sanitize_single_line` in `packages/quickdraw/rust/qd/src/ui_slot.rs`.
 */
function sanitizeSingleLine(input: string): string {
  let out = "";
  let changed = false;
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (!isControl) {
      out += ch;
      continue;
    }
    changed = true;
    if (ch === "\t" || ch === "\n" || ch === "\r") {
      out += " ";
    }
  }
  return changed ? out : input;
}

export function renderUiNodeCompact(node: UiNode): string {
  switch (node.type) {
    case "empty":
      return "";
    case "text":
      return sanitizeSingleLine(node.content);
    case "badge": {
      const label = sanitizeSingleLine(node.label);
      return label === "" ? "" : `[${label}]`;
    }
    case "status_item": {
      const sigil = STATUS_SIGIL[node.status];
      const label = sanitizeSingleLine(node.label);
      const detail = node.detail !== undefined ? sanitizeSingleLine(node.detail) : "";
      const head = label === "" ? sigil : `${sigil} ${label}`;
      return detail === "" ? head : `${head} · ${detail}`;
    }
    case "key_value": {
      const key = sanitizeSingleLine(node.key);
      const value = sanitizeSingleLine(node.value);
      return `${key}: ${value}`;
    }
    case "progress": {
      const label = sanitizeSingleLine(node.label);
      const prefix = node.status !== undefined ? `${STATUS_SIGIL[node.status]} ` : "";
      const counter = node.total !== undefined ? `${node.current}/${node.total}` : `${node.current}`;
      return label === "" ? `${prefix}${counter}` : `${prefix}${label} ${counter}`;
    }
    case "list": {
      const parts: string[] = [];
      for (const item of node.items) {
        const rendered = renderUiNodeCompact(item);
        if (rendered.trim() === "") continue;
        parts.push(node.ordered === true ? `${parts.length + 1}. ${rendered}` : rendered);
      }
      return parts.join(" · ");
    }
    case "diff": {
      const label = node.label !== undefined ? sanitizeSingleLine(node.label) : "";
      if (label !== "") return `diff: ${label}`;
      const delLines = node.before === "" ? 0 : node.before.split(/\r?\n/).length;
      const addLines = node.after === "" ? 0 : node.after.split(/\r?\n/).length;
      return `diff -${delLines}/+${addLines}`;
    }
    case "action": {
      const label = sanitizeSingleLine(node.label);
      return label === "" ? "" : `[${label}]`;
    }
    case "stack": {
      const parts = node.children.map(renderUiNodeCompact).filter((part) => part.trim() !== "");
      if (parts.length === 0) return "";
      if (node.direction === "vertical") return parts.join(" · ");
      const sep = node.gap === "normal" ? "  " : node.gap === "none" ? "" : " ";
      return parts.join(sep);
    }
  }
}

function parseUiSlotNode(row: UiSlotRow): UiNode | null {
  try {
    const raw: unknown = JSON.parse(row.nodeJson);
    const parsed = uiNodeSchema.safeParse(raw);
    if (!parsed.success || parsed.data.type === "empty") return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function projectSlotText(rows: readonly UiSlotRow[], slotId: UiSlotRow["slotId"]): string[] {
  const matching = rows
    .filter((row) => row.slotId === slotId)
    .toSorted((a, b) => compareText(a.ownerId, b.ownerId) || compareText(a.id, b.id));
  const out: string[] = [];
  for (const row of matching) {
    const node = parseUiSlotNode(row);
    if (node === null) continue;
    const text = renderUiNodeCompact(node);
    if (text.trim() !== "") out.push(text);
  }
  return out;
}

export function projectStatuslineLeftSlot(rows: readonly UiSlotRow[]): string | null {
  const matching = rows
    .filter((row) => row.slotId === "statusline_left")
    .toSorted((a, b) => compareText(a.ownerId, b.ownerId) || compareText(a.id, b.id));
  const leftParts: string[] = [];
  const noteParts: string[] = [];
  for (const row of matching) {
    const node = parseUiSlotNode(row);
    if (node === null) continue;
    if (row.ownerId === "core" && node.type === "text") {
      const cut = node.content.indexOf(STATUSLINE_NOTE_SEP);
      if (cut !== -1) {
        const left = sanitizeSingleLine(node.content.slice(0, cut));
        const note = sanitizeSingleLine(node.content.slice(cut + STATUSLINE_NOTE_SEP.length));
        if (left.trim() !== "") leftParts.push(left);
        if (note.trim() !== "") noteParts.push(note);
        continue;
      }
    }
    const text = renderUiNodeCompact(node);
    if (text.trim() !== "") leftParts.push(text);
  }
  if (leftParts.length === 0 && noteParts.length === 0) return null;
  const left = leftParts.join(" · ");
  const note = noteParts.join(" · ");
  return note === "" ? left : `${left}${STATUSLINE_NOTE_SEP}${note}`;
}

export const BLOCK_UI_SLOT_IDS = [
  "session_header",
  "turn_progress",
  "transcript_inline",
  "sidebar_panel",
] as const satisfies readonly UiSlotRow["slotId"][];

const BLOCK_UI_SLOT_ORDER = new Map<string, number>(BLOCK_UI_SLOT_IDS.map((id, index) => [id, index]));

export function projectBlockUiSlots(rows: readonly UiSlotRow[]): UiSlotRow[] {
  const out: UiSlotRow[] = [];
  for (const row of rows) {
    if (!BLOCK_UI_SLOT_ORDER.has(row.slotId)) continue;
    if (parseUiSlotNode(row) === null) continue;
    out.push(row);
  }
  return out.toSorted(
    (a, b) =>
      (BLOCK_UI_SLOT_ORDER.get(a.slotId) ?? 0) - (BLOCK_UI_SLOT_ORDER.get(b.slotId) ?? 0) ||
      compareText(a.ownerId, b.ownerId) ||
      compareText(a.id, b.id),
  );
}

export function projectTurnProgressSlot(rows: readonly UiSlotRow[]): string {
  return projectSlotText(rows, "turn_progress").join(" · ");
}
