import type { HarnessClient } from "@inhuman.tools/harness-peer/client";
import { SessionTurn, type UserAttachmentIdentity, type UserVisualIdentity } from "@inhuman.tools/harness-model";
import { isAtTip, previousPin, resolvedTip } from "@inhuman.tools/harness-model/session";
import {
  draftFromStored,
  loadStoredVisual,
  turnVisualPayload,
  type StoredVisual,
  type VisualAssetPort,
} from "@inhuman.tools/harness-ui";

import { fillDraft, hasDraftSlot, noteDraft, releaseFilledDraft } from "./draft-slot.js";
import { readEmbed } from "./embed.js";

export type EditClient = {
  readonly attaching: boolean;
  readonly link: unknown;
  readonly attachedSessionId?: string | null;
  readonly session: {
    readonly root: {
      readonly uuid: string;
      readonly sessionId?: string;
      readonly head?: unknown;
      readonly tip?: SessionTurn | null;
      findRunningTurn: () => unknown;
    };
  } | null;
  readonly runtime: Pick<HarnessClient["runtime"], "turns">;
  visualPort(): VisualAssetPort | null | undefined;
};

export type EditCut =
  | {
      readonly kind: "prefill";
      readonly prompt: string;
      readonly visuals: readonly UserVisualIdentity[];
      readonly attachments: readonly UserAttachmentIdentity[];
    }
  | {
      readonly kind: "rewind";
      readonly turnId: string;
      readonly prompt: string;
      readonly visuals: readonly UserVisualIdentity[];
      readonly attachments: readonly UserAttachmentIdentity[];
    };

/**
 * Confirming a message cuts to the pin before it, because that prompt is what
 * gets resent. The first pin has no earlier pin, so the draft is filled and
 * the tape stays. Same cut as TUI history confirm (`packages/harness/src/tui/tea.ts`).
 */
export function editCut(turn: SessionTurn): EditCut {
  const text = String(turn.prompt);
  const visuals = turn.visuals;
  const attachments = turn.attachments;
  const before = previousPin(turn);
  if (before == null) return { kind: "prefill", prompt: text, visuals, attachments };
  return { kind: "rewind", turnId: before.uuid, prompt: text, visuals, attachments };
}

/** The turn `runtime.turns.rewind` names to put head back on the retained tip. Null while already there. */
export function restoreTarget(head: SessionTurn, tip: SessionTurn | null): string | null {
  if (isAtTip(head, tip)) return null;
  return resolvedTip(head, tip)?.uuid ?? null;
}

const inflight = new Set<string>();

function sessionIdOf(client: EditClient): string | null {
  const session = client.session;
  if (session == null) return null;
  if (client.attachedSessionId !== undefined) return client.attachedSessionId;
  return session.root.sessionId ?? session.root.uuid;
}

export function canEditMessages(client: EditClient): boolean {
  return (
    client.session != null &&
    sessionIdOf(client) != null &&
    !client.attaching &&
    client.link == null &&
    client.session.root.findRunningTurn() == null
  );
}

/**
 * Inline editing belongs to the page that owns its send path. The native embed
 * keeps the draft hand-off: its composer lives outside the page.
 */
export function canEditInline(client: EditClient): boolean {
  return canEditMessages(client) && embedPoster() == null;
}

/**
 * Commits an inline edit: reopen the pictures, cut to the pin before the turn,
 * and resend the edited prompt. A failed send puts head back on the retained
 * tip so the tape stays whole. Returns a notice for the block, or null.
 */
export async function commitEdit(client: EditClient, turn: SessionTurn, prompt: string): Promise<string | null> {
  const session = client.session;
  const sessionId = sessionIdOf(client);
  if (session == null || sessionId == null || !canEditMessages(client)) return "That message could not be edited.";
  const key = session.root.uuid;
  if (inflight.has(key)) return "That message could not be edited.";
  const cut = editCut(turn);
  if (prompt.trim() === "" && cut.visuals.length === 0 && cut.attachments.length === 0) return "The message is empty.";
  inflight.add(key);
  try {
    const opened = await reopenVisuals(client.visualPort() ?? null, cut.visuals);
    if (client.session !== session) return null;
    if (opened == null) return "The picture could not be reopened.";
    if (cut.kind === "rewind") {
      try {
        await client.runtime.turns.rewind({ sessionId, turnId: cut.turnId });
      } catch (error) {
        return error instanceof Error ? error.message : "That message could not be edited.";
      }
      if (client.session !== session) return null;
    }
    const visuals = turnVisualPayload(opened.map(draftFromStored));
    const attachments = cut.attachments.map((att) => ({ id: att.id }));
    let status = "Message was not accepted.";
    try {
      await client.runtime.turns.start({
        sessionId,
        prompt,
        ...(visuals.length === 0 ? {} : { visuals }),
        ...(attachments.length === 0 ? {} : { attachments }),
      });
      return null;
    } catch (error) {
      status = error instanceof Error ? error.message : "Could not send the edited message.";
    }
    if (client.session !== session) return null;
    // The cut landed but the send did not: put head back on the retained tip.
    const head = session.root.head;
    if (cut.kind === "rewind" && head instanceof SessionTurn) {
      const back = restoreTarget(head, session.root.tip ?? null);
      if (back != null) {
        try {
          await client.runtime.turns.rewind({ sessionId, turnId: back });
        } catch {
          // Best effort: the notice already says the send failed.
        }
      }
    }
    return status;
  } finally {
    inflight.delete(key);
  }
}

/** Where an edit's prompt lands when the page has no composer of its own: the native client's draft. */
export type EditSink = (prompt: string, visuals: readonly StoredVisual[]) => void;

export async function editMessage(client: EditClient, turn: SessionTurn, sink?: EditSink): Promise<void> {
  const session = client.session;
  const sessionId = sessionIdOf(client);
  if (session == null || sessionId == null || !canEditMessages(client)) return;
  const key = session.root.uuid;
  if (inflight.has(key)) return;
  // Rewinding with nowhere to put the prompt would drop the message.
  const bridged = sink != null || embedPoster() != null;
  if (!hasDraftSlot(key) && !bridged) return;
  const cut = editCut(turn);
  inflight.add(key);
  try {
    const opened = await reopenVisuals(client.visualPort() ?? null, cut.visuals);
    if (client.session !== session) return;
    if (opened == null) {
      noteDraft(key, "The picture could not be reopened.");
      return;
    }
    if (cut.kind === "rewind") {
      try {
        await client.runtime.turns.rewind({ sessionId, turnId: cut.turnId });
      } catch (error) {
        noteDraft(key, error instanceof Error ? error.message : "That message could not be edited.");
        return;
      }
      if (client.session !== session) return;
    }
    fillDraft(key, cut.prompt, opened.map(draftFromStored));
    postEditDraft(cut.prompt, opened);
    sink?.(cut.prompt, opened);
  } finally {
    inflight.delete(key);
  }
}

export async function restoreMessages(client: EditClient, head: SessionTurn, tip: SessionTurn | null): Promise<void> {
  const session = client.session;
  const sessionId = sessionIdOf(client);
  const turnId = restoreTarget(head, tip);
  if (
    session == null ||
    sessionId == null ||
    turnId == null ||
    !canEditMessages(client) ||
    inflight.has(session.root.uuid)
  )
    return;
  const key = session.root.uuid;
  inflight.add(key);
  try {
    await client.runtime.turns.rewind({ sessionId, turnId });
    if (client.session !== session) return;
    releaseFilledDraft(key);
  } catch (error) {
    noteDraft(key, error instanceof Error ? error.message : "Later messages were not restored.");
  } finally {
    inflight.delete(key);
  }
}

async function reopenVisuals(
  port: VisualAssetPort | null,
  visuals: readonly UserVisualIdentity[],
): Promise<readonly StoredVisual[] | null> {
  if (visuals.length === 0) return [];
  if (port == null) return null;
  const opened: StoredVisual[] = [];
  for (const visual of visuals) {
    const read = await reopenOne(port, visual);
    if (read == null) return null;
    opened.push(read);
  }
  return opened;
}

async function reopenOne(port: VisualAssetPort, visual: UserVisualIdentity): Promise<StoredVisual | null> {
  try {
    const read = await loadStoredVisual(
      {
        id: visual.id,
        mime: visual.mime,
        width: visual.width,
        height: visual.height,
        resizedFrom: visual.resizedFrom ?? null,
        sourcePath: visual.sourcePath ?? null,
      },
      port,
    );
    if (read?.id !== visual.id) return null;
    return read;
  } catch {
    return null;
  }
}

/** Present only inside `?embed=1` when the native shell is listening. */
function embedPoster(): ((body: string) => void) | null {
  if (typeof window === "undefined") return null;
  if (!readEmbed(window.location.search).active) return null;
  const bridge: unknown = Reflect.get(window, "ReactNativeWebView");
  if (typeof bridge !== "object" || bridge == null) return null;
  const post: unknown = Reflect.get(bridge, "postMessage");
  if (typeof post !== "function") return null;
  return (body: string) => {
    Reflect.apply(post, bridge, [body]);
  };
}

function postEditDraft(prompt: string, visuals: readonly StoredVisual[]): void {
  const post = embedPoster();
  if (post == null) return;
  const body: {
    kind: "inhuman:edit-draft";
    prompt: string;
    visuals: StoredVisual[];
  } = {
    kind: "inhuman:edit-draft",
    prompt,
    visuals: visuals.map((visual) => ({
      id: visual.id,
      mime: visual.mime,
      bytesBase64: visual.bytesBase64,
      width: visual.width,
      height: visual.height,
      resizedFrom: visual.resizedFrom,
      sourcePath: visual.sourcePath,
    })),
  };
  post(JSON.stringify(body));
}
