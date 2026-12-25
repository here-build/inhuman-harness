/**
 * `tip` is a synced pointer next to `head`. Pin = nonempty prompt.
 * Suffix tape keeps blank turns. Torn ceiling collapses to at-tip.
 */
import { prompt } from "@inhuman.tools/harness-commons";
import { describe, expect, it } from "vitest";

import {
  futurePins,
  futureTurns,
  isAtTip,
  isRewindPin,
  onTipChain,
  pastPins,
  previousPin,
  resolvedTip,
  rewindPinsFrom,
} from "../rewind.js";
import { SessionDocument } from "../SessionDocument.js";
import { SessionSystemPrompt } from "../SessionSystemPrompt.js";
import { SessionTurn } from "../turn/session-turn.js";

function replicaOf(owner: SessionDocument): { readonly root: SessionDocument["root"]; [Symbol.dispose](): void } {
  const doc = SessionDocument.connect(owner);
  return {
    get root() {
      return doc.root;
    },
    [Symbol.dispose]() {
      doc.destroy();
    },
  };
}

function turn(tail: SessionSystemPrompt | SessionTurn, text: string): SessionTurn {
  return new SessionTurn({ turnTail: tail, prompt: prompt.user`${text}`, queue: [] });
}

describe("Agent.tip / rewind walks", () => {
  it("tip rehydrates next to head", () => {
    const doc = SessionDocument.create("s-tip", "/tmp/tip");
    const a = turn(new SessionSystemPrompt(), "one");
    const b = turn(a, "two");
    doc.root.head = b;
    doc.root.tip = b;
    using replica = replicaOf(doc);
    expect({
      head: replica.root.head?.uuid,
      tip: replica.root.tip?.uuid,
      agentTip: replica.root.agent.tip?.uuid,
    }).toEqual({
      head: b.uuid,
      tip: b.uuid,
      agentTip: b.uuid,
    });
    doc.destroy();
  });

  it("pins skip blanks; suffix tape keeps them; torn chain is at-tip", () => {
    const genesis = new SessionSystemPrompt();
    const one = turn(genesis, "one");
    const cont = turn(one, "");
    const emptyCompact = turn(cont, "  ");
    const compactFocus = turn(emptyCompact, "rewrite auth");
    const skill = turn(compactFocus, "/review src");
    const two = turn(skill, "two");
    const fork = turn(genesis, "other session");

    const blank = turn(genesis, "");
    const withVisual = new SessionTurn({
      turnTail: genesis,
      prompt: prompt.user``,
      visualsJson: JSON.stringify([
        { id: "v1", mime: "image/png", width: 10, height: 10, resizedFrom: null, sourcePath: null },
      ]),
      queue: [],
    });
    const withAttachment = new SessionTurn({
      turnTail: genesis,
      prompt: prompt.user``,
      attachmentsJson: JSON.stringify([
        { id: "a1", name: "doc.pdf", mime: "application/pdf", size: 42, kind: "pdf" },
      ]),
      queue: [],
    });

    expect({
      pins: rewindPinsFrom(two).map((row) => row.prompt),
      pastFromTwo: pastPins(two).map((row) => row.prompt),
      previousFromTwo: previousPin(two)?.prompt,
      blanks: [cont, emptyCompact].map(isRewindPin),
      mediaPins: [isRewindPin(blank), isRewindPin(withVisual), isRewindPin(withAttachment)],
      compactFocus: isRewindPin(compactFocus),
      skill: isRewindPin(skill),
      atRest: {
        atTip: isAtTip(two, two),
        future: futureTurns(two, two).map((row) => row.prompt),
      },
      rewoundToOne: {
        atTip: isAtTip(one, two),
        resolved: resolvedTip(one, two)?.prompt,
        onChain: [one, cont, emptyCompact, compactFocus, skill, two].map((row) => onTipChain(row, two, one)),
        fork: onTipChain(fork, two, one),
        suffix: futureTurns(one, two).map((row) => row.prompt),
        futurePins: futurePins(one, two).map((row) => row.prompt),
        past: pastPins(one).map((row) => row.prompt),
      },
      torn: {
        resolved: resolvedTip(two, fork)?.prompt,
        atTip: isAtTip(two, fork),
        suffix: futureTurns(two, fork).map((row) => row.prompt),
      },
      nullTip: {
        resolved: resolvedTip(two, null)?.prompt,
        atTip: isAtTip(two, null),
      },
    }).toEqual({
      pins: ["two", "/review src", "rewrite auth", "one"],
      pastFromTwo: ["/review src", "rewrite auth", "one"],
      previousFromTwo: "/review src",
      blanks: [false, false],
      mediaPins: [false, true, true],
      compactFocus: true,
      skill: true,
      atRest: { atTip: true, future: [] },
      rewoundToOne: {
        atTip: false,
        resolved: "two",
        onChain: [true, true, true, true, true, true],
        fork: false,
        suffix: ["", "  ", "rewrite auth", "/review src", "two"],
        futurePins: ["rewrite auth", "/review src", "two"],
        past: [],
      },
      torn: { resolved: "two", atTip: true, suffix: [] },
      nullTip: { resolved: "two", atTip: true },
    });
  });
});
