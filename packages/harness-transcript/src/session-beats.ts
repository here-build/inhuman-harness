import type { SessionOverview, SessionRoot, SessionTurn } from "@inhuman.tools/harness-model";
import { readListParts, type ReadPart } from "@inhuman.tools/harness-ui/blocks/read-line";

import type { TranscriptHost } from "./context.js";
import { pluginProgress, type PluginProgressCopy, type PluginSnapshot } from "./plugin-progress.js";
import { agentSpans, modelSpans, stickyBeats } from "./tape-beats.js";
import { beatBodyShape, turnOutline } from "./tape-live.js";
import { turnsOldestFirst, type LookItem, type LookVerb } from "./tape-read.js";

// Keep cumulative historical logs out of the streaming render hot path. Cache only
// strings and projected items; this must not retain the session document.
const progressByTurn = new WeakMap<
  SessionTurn,
  {
    readonly keys: readonly (string | undefined)[];
    readonly items: ReturnType<typeof pluginProgress>;
  }
>();

function progressCacheKey(copy: PluginProgressCopy | undefined): string {
  if (copy === undefined) return "";
  return JSON.stringify([
    copy.goalProgressLabel,
    copy.goalClearedStatus,
    copy.goalLoopsLeftSuffix,
    copy.taskPendingStatus,
    copy.taskActiveStatus,
    copy.taskLimboStatus,
    copy.taskCompletedStatus,
    copy.taskDroppedStatus,
    copy.taskAfterPrefix,
  ]);
}

function turnProgress(turn: SessionTurn, previous: PluginSnapshot, current: PluginSnapshot, copy?: PluginProgressCopy) {
  const keys = [
    previous["tasks:state"],
    previous["goal:state"] ?? previous["inhuman-plugin-goal:state"],
    current["tasks:state"],
    current["goal:state"] ?? current["inhuman-plugin-goal:state"],
    progressCacheKey(copy),
  ];
  const cached = progressByTurn.get(turn);
  if (cached != null && keys.every((key, index) => key === cached.keys[index])) return cached.items;
  const items = pluginProgress(previous, current, copy);
  progressByTurn.set(turn, { keys, items });
  return items;
}

function outlineThoughts(id: string, hasThoughts: boolean): { readonly id: string; readonly text: string }[] {
  if (!hasThoughts) return [];
  return [{ id, text: "" }];
}

/** A session's rounds laid out for both lanes. Spans cross turns; a turn alone cannot see the round before it. */
export function sessionBeats(root: SessionRoot, copy?: PluginProgressCopy) {
  let previous: PluginSnapshot = {};
  return stickyBeats(
    agentSpans(
      modelSpans(
        turnsOldestFirst(root).flatMap((turn) => {
          // End snapshots cannot locate actions within historical rounds. Keep every
          // transition, but place this turn's delta on its last round. The head uses
          // live state so hooks and /goal update even without a tool or completion.
          const snapshot = turn === root.head ? root.pluginState : turn.pluginState;
          const items = snapshot == null ? [] : turnProgress(turn, previous, snapshot, copy);
          if (snapshot != null) previous = snapshot;
          const outlines = [...turnOutline(turn, root.path)];
          if (items.length > 0) {
            let last = outlines.at(-1);
            if (last == null || last.id === `${turn.uuid}:user`) {
              last = {
                id: `${turn.uuid}:round`,
                mark: null,
                model: "",
                connection: "",
                hasThoughts: false,
                memories: [],
                ask: false,
                bodyShape: beatBodyShape([]),
                agents: [],
                settles: [],
              };
              outlines.push(last);
            }
            outlines[outlines.length - 1] = {
              ...last,
              mark: {
                title: last.mark?.title ?? "",
                description: last.mark?.description ?? "",
                items: [...(last.mark?.items ?? []), ...items],
              },
            };
          }
          return outlines.map((outline) => ({
            id: outline.id,
            mark: outline.mark,
            model: outline.model,
            connection: outline.connection,
            thoughts: outlineThoughts(outline.id, outline.hasThoughts),
            memories: outline.memories,
            ask: outline.ask,
            bodyShape: outline.bodyShape,
            agents: outline.agents,
            settles: outline.settles,
            turn,
          }));
        }),
      ),
    ),
  );
}

/** The kernel's glance of a session, when it lists one. */
export function glanceOf(host: Pick<TranscriptHost, "kernel">, sessionId: string): SessionOverview | null {
  const sessions = host.kernel?.root.sessions;
  return sessions != null && Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : null;
}

export const LOOK_VERB: Readonly<Record<LookVerb, string>> = {
  read: "Reading",
  search: "Searching for",
  find: "Finding",
};

/** Optional localized read-verb labels for {@link lookVerbs}. */
export interface LookVerbCopy {
  readonly lookReadVerb?: string;
  readonly lookSearchVerb?: string;
  readonly lookFindVerb?: string;
}

/** Resolves read-family verb labels with optional {@link VoiceCatalog} overrides. */
export function lookVerbs(copy?: LookVerbCopy): Readonly<Record<LookVerb, string>> {
  if (copy == null) return LOOK_VERB;
  return {
    read: copy.lookReadVerb ?? LOOK_VERB.read,
    search: copy.lookSearchVerb ?? LOOK_VERB.search,
    find: copy.lookFindVerb ?? LOOK_VERB.find,
  };
}

/** A run of read-family calls: one sentence per verb, in call order. */
export function lookSentences(items: readonly LookItem[]): LookItem[][] {
  const sentences: LookItem[][] = [];
  for (const item of items) {
    const last = sentences.at(-1);
    if (last?.[0]?.verb === item.verb) last.push(item);
    else sentences.push([item]);
  }
  return sentences;
}

/** The labels as one list sentence. A runtime without `Intl.ListFormat` still gets "a, b and c". */
export function lookParts(labels: readonly string[], locales?: readonly string[]): readonly ReadPart[] {
  try {
    return readListParts(labels, locales);
  } catch {
    const parts: ReadPart[] = [];
    for (const [index, label] of labels.entries()) {
      if (index > 0) parts.push({ kind: "text", text: index === labels.length - 1 ? " and " : ", " });
      parts.push({ kind: "path", label });
    }
    return parts;
  }
}
