import type { HarnessClient } from "@inhuman.tools/harness-peer/client";
import { reasoningEffortOf, type ReasoningEffort } from "@inhuman.tools/harness-model";
import { turnVisualPayload } from "@inhuman.tools/harness-ui";

import { cloneDraftPicture, type DraftPicture } from "./draft-slot.js";
import type { ModelChoice } from "./model-choice.js";

export type StagedPermission = "manual" | "auto" | "yolo";

/** One project's unsent first message. Plain fields: the composer repaints them. */
export type SessionStage = {
  draft: string;
  pictures: DraftPicture[];
  revision: number;
  /** Null until the person picks. The mint seed stays on the daemon. */
  model: ModelChoice | null;
  /** Null until the person picks. A pick is not the kernel default. */
  permission: StagedPermission | null;
  /** Null until the person picks. Empty string clears to default. */
  reasoningEffort: ReasoningEffort | "" | null;
  sending: boolean;
  status: string;
};

type PendingSession = {
  readonly prompt: string;
  readonly pictures: readonly DraftPicture[];
  readonly status?: string;
};

type AdmitResult = { readonly ok: true; readonly status: string } | { readonly ok: false; readonly status: string };

const stages = new Map<string, SessionStage>();
const pending = new Map<string, PendingSession>();
const focusListeners = new Set<() => void>();

export function stageOf(path: string): SessionStage {
  let stage = stages.get(path);
  if (stage == null) {
    stage = {
      draft: "",
      pictures: [],
      revision: 0,
      model: null,
      permission: null,
      reasoningEffort: null,
      sending: false,
      status: "",
    };
    stages.set(path, stage);
  }
  return stage;
}

/** Project keys win, including an empty string, matching session mint. */
export function mintedModel(
  kernel: Readonly<Record<string, string>> | null | undefined,
  project: Readonly<Record<string, string>> | null | undefined,
): ModelChoice {
  const connection = own(project, "connection") ?? own(kernel, "connection") ?? "";
  const model = own(project, "model") ?? own(kernel, "model") ?? "";
  return { connection, model };
}

/** Project keys win, including an empty string, matching session mint. */
export function mintedReasoningEffort(
  kernel: Readonly<Record<string, string>> | null | undefined,
  project: Readonly<Record<string, string>> | null | undefined,
): ReasoningEffort | null {
  return reasoningEffortOf(own(project, "reasoningEffort") ?? own(kernel, "reasoningEffort"));
}

/** A missing key inherits. An empty string is a real value and wins. */
function own(record: Readonly<Record<string, string>> | null | undefined, key: string): string | null {
  if (record == null || !Object.hasOwn(record, key)) return null;
  const value = record[key];
  return typeof value === "string" ? value.trim() : null;
}

export function queueSession(id: string, payload: PendingSession): void {
  pending.set(id, {
    prompt: payload.prompt,
    pictures: payload.pictures.map(cloneDraftPicture),
    ...(payload.status === undefined ? {} : { status: payload.status }),
  });
}

export function peekSession(id: string): PendingSession | null {
  return pending.get(id) ?? null;
}

export function takeSession(id: string): PendingSession | null {
  const payload = pending.get(id) ?? null;
  if (payload != null) pending.delete(id);
  return payload;
}

export function dropSession(id: string): void {
  pending.delete(id);
}

export function focusStage(): void {
  for (const listener of focusListeners) listener();
}

export function subscribeStageFocus(listener: () => void): () => void {
  focusListeners.add(listener);
  return () => {
    focusListeners.delete(listener);
  };
}

export function resetNewSessions(): void {
  stages.clear();
  pending.clear();
  focusListeners.clear();
}

/**
 * Admit the queued first turn onto a newly HTTP-created session once its WS room opens.
 * Session creation (`runtime.sessions.create`) and staged settings/permission were already applied over HTTP.
 */
export async function admitStagedSession(
  turns: Pick<HarnessClient["runtime"]["turns"], "start">,
  sessionId: string,
  payload: PendingSession,
): Promise<AdmitResult> {
  const visuals = turnVisualPayload(payload.pictures);
  try {
    await turns.start({
      sessionId,
      prompt: payload.prompt,
      ...(visuals.length === 0 ? {} : { visuals }),
    });
    return { ok: true, status: payload.status ?? "" };
  } catch (error) {
    return {
      ok: false,
      status: error instanceof Error ? error.message : "Message was not accepted. Your draft is saved.",
    };
  }
}
