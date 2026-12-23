import type { SessionTurn } from "@inhuman.tools/harness-model";
import { comparer, computed, type IComputedValue } from "mobx";

import { groupBeats, type ProgressMark, type TapeBeat } from "./tape-beats.js";
import { type AgentCell, type MemoryCell, projectUserTurn } from "./tape-read.js";

export type BeatBodyShape = "reads" | "empty" | "other";

export type BeatOutline = {
  readonly id: string;
  readonly mark: ProgressMark | null;
  readonly model: string;
  readonly connection: string;
  readonly hasThoughts: boolean;
  readonly memories: readonly MemoryCell[];
  /** The round answers a user ask: a new question breaks any open reasoning run. */
  readonly ask: boolean;
  readonly bodyShape: BeatBodyShape;
  /** The full cells: the flight deck draws live agents from the outline itself. */
  readonly agents: readonly (AgentCell & { readonly live: boolean })[];
  readonly settles: readonly string[];
};

export function beatBodyShape(
  cells: readonly { readonly kind: string; readonly id?: string }[],
  decked?: ReadonlySet<string>,
): BeatBodyShape {
  const visible =
    decked == null || decked.size === 0
      ? cells
      : cells.filter((cell) => cell.kind !== "agent" || (cell.id != null && !decked.has(cell.id)));
  if (visible.length === 0) return "empty";
  return visible.every((cell) => cell.kind === "reads" || cell.kind === "revisit") ? "reads" : "other";
}

type TurnLive = {
  readonly path: string;
  readonly beats: IComputedValue<TapeBeat[]>;
  readonly outline: IComputedValue<BeatOutline[]>;
  readonly byId: Map<string, IComputedValue<TapeBeat | undefined>>;
  readonly thoughtsById: Map<string, IComputedValue<TapeBeat["thoughts"]>>;
};

// Keyed by the turn. The value closes over the path string, not the session, so leaving the session can collect the document.
const lives = new WeakMap<SessionTurn, TurnLive>();

function turnLive(turn: SessionTurn, projectPath: string): TurnLive {
  const existing = lives.get(turn);
  if (existing?.path === projectPath) return existing;
  const beats = computed(() => groupBeats(projectUserTurn(turn, projectPath)), { name: "turnBeats" });
  // A token changes response text but not beat identity, marks, or thought presence.
  // Object.is would treat each new outline array as a change and re-render every other beat.
  const outline = computed(
    () =>
      beats.get().map((beat) => ({
        id: beat.id,
        mark: beat.mark,
        model: beat.model,
        connection: beat.connection,
        hasThoughts: beat.thoughts.length > 0,
        memories: beat.memories,
        ask: beat.cells.some((cell) => cell.kind === "user"),
        bodyShape: beatBodyShape(beat.cells),
        agents: beat.agents.map((agent) => ({ ...agent, live: agent.outcome === "live" })),
        settles: beat.settles,
      })),
    { equals: comparer.structural, name: "turnOutline" },
  );
  const created: TurnLive = {
    path: projectPath,
    beats,
    outline,
    byId: new Map(),
    thoughtsById: new Map(),
  };
  lives.set(turn, created);
  return created;
}

export function turnOutline(turn: SessionTurn, projectPath: string): readonly BeatOutline[] {
  return turnLive(turn, projectPath).outline.get();
}

export function turnBeats(turn: SessionTurn, projectPath: string): readonly TapeBeat[] {
  return turnLive(turn, projectPath).beats.get();
}

const EMPTY_THOUGHTS: TapeBeat["thoughts"] = [];

/** Per-beat structural selector so streaming tokens in round N do not re-render settled rounds 1..N-1. */
export function turnBeat(turn: SessionTurn, projectPath: string, beatId: string): TapeBeat | undefined {
  const live = turnLive(turn, projectPath);
  let selector = live.byId.get(beatId);
  if (selector === undefined) {
    selector = computed(() => live.beats.get().find((item) => item.id === beatId), {
      equals: comparer.structural,
      name: `turnBeat:${beatId}`,
    });
    live.byId.set(beatId, selector);
  }
  return selector.get();
}

/** Per-beat thoughts selector so prose deltas do not re-render ThoughtNotes. */
export function turnBeatThoughts(turn: SessionTurn, projectPath: string, beatId: string): TapeBeat["thoughts"] {
  const live = turnLive(turn, projectPath);
  let selector = live.thoughtsById.get(beatId);
  if (selector === undefined) {
    selector = computed(() => live.beats.get().find((item) => item.id === beatId)?.thoughts ?? EMPTY_THOUGHTS, {
      equals: comparer.structural,
      name: `turnBeatThoughts:${beatId}`,
    });
    live.thoughtsById.set(beatId, selector);
  }
  return selector.get();
}
