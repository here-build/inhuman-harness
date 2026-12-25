import type { SessionRoot } from "@inhuman.tools/harness-model";
import { readListParts, type ReadPart } from "@inhuman.tools/harness-ui/blocks/read-line";

import type { TranscriptHost, TranscriptSessionGlance } from "./context.js";
import { agentSpans, modelSpans, stickyBeats } from "./tape-beats.js";
import { turnOutline } from "./tape-live.js";
import { turnsOldestFirst, type LookItem, type LookVerb } from "./tape-read.js";

function outlineThoughts(id: string, hasThoughts: boolean): { readonly id: string; readonly text: string }[] {
  if (!hasThoughts) return [];
  return [{ id, text: "" }];
}

/** A session's rounds laid out for both lanes. Spans cross turns; a turn alone cannot see the round before it. */
export function sessionBeats(root: SessionRoot) {
  return stickyBeats(
    agentSpans(
      modelSpans(
        turnsOldestFirst(root).flatMap((turn) =>
          turnOutline(turn, root.path).map((outline) => ({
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
          })),
        ),
      ),
    ),
  );
}

/** The kernel's glance of a session, when it lists one. */
export function glanceOf(host: Pick<TranscriptHost, "kernel">, sessionId: string): TranscriptSessionGlance | null {
  const root = host.kernel?.root;
  if (root == null) return null;
  const sessions = root.sessions ?? root.sessionsById;
  return sessions != null && Object.hasOwn(sessions, sessionId) ? (sessions[sessionId] ?? null) : null;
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
