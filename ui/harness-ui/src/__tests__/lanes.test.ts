import { describe, expect, it } from "vitest";

import { solveLaneSlots, type LaneSlotInput, type LaneSlotOutput } from "../positioning/lanes.js";

describe("solveLaneSlots", () => {
  it.each<{
    name: string;
    inputs: readonly LaneSlotInput[];
    gap?: number;
    limit?: number;
    expected: readonly LaneSlotOutput[];
  }>([
    {
      name: "aligns separated notes to their beat rows and stretches down to spanBottom",
      inputs: [
        { id: "n1", startTop: 20, naturalHeight: 60, spanBottom: 220 },
        { id: "n2", startTop: 260, naturalHeight: 50, spanBottom: 420 },
      ],
      expected: [
        { id: "n1", top: 20, height: 200 },
        { id: "n2", top: 260, height: 160 },
      ],
    },
    {
      name: "pushes colliding notes below previous notes plus gap",
      inputs: [
        { id: "n1", startTop: 0, naturalHeight: 140, spanBottom: 100 },
        { id: "n2", startTop: 90, naturalHeight: 80, spanBottom: 300 },
      ],
      gap: 16,
      expected: [
        { id: "n1", top: 0, height: 140 },
        { id: "n2", top: 156, height: 144 },
      ],
    },
    {
      name: "preserves model span feet down to the last beat bottom",
      inputs: [{ id: "model", startTop: 40, naturalHeight: 48, spanBottom: 520 }],
      expected: [{ id: "model", top: 40, height: 480 }],
    },
    {
      name: "clamps sticky-glide height before subsequent slots in a single unified right track",
      inputs: [
        { id: "progress", startTop: 0, naturalHeight: 60, spanBottom: 900 },
        { id: "thoughts", startTop: 200, naturalHeight: 80, spanBottom: 900 },
        { id: "model", startTop: 500, naturalHeight: 50, spanBottom: 550 },
      ],
      expected: [
        { id: "progress", top: 0, height: 192 },
        { id: "thoughts", top: 200, height: 292 },
        { id: "model", top: 500, height: 50 },
      ],
    },
    {
      name: "restores full sticky-bottom glide for a standalone end-aligned model slot",
      inputs: [{ id: "model", startTop: 40, naturalHeight: 48, spanBottom: 520, align: "end" }],
      expected: [{ id: "model", top: 40, height: 480 }],
    },
    {
      name: "lets an end-aligned model slot glide after an earlier annotation ends",
      inputs: [
        { id: "progress", startTop: 0, naturalHeight: 60, spanBottom: 200 },
        { id: "model", startTop: 0, naturalHeight: 50, spanBottom: 900, align: "end" },
      ],
      expected: [
        { id: "progress", top: 0, height: 200 },
        { id: "model", top: 208, height: 692 },
      ],
    },
    {
      name: "keeps prior sticky-top glide and places an end-aligned model cleanly at span foot without overlap",
      inputs: [
        { id: "progress", startTop: 0, naturalHeight: 60, spanBottom: 900 },
        { id: "thoughts", startTop: 200, naturalHeight: 80, spanBottom: 900 },
        { id: "model", startTop: 0, naturalHeight: 50, spanBottom: 550, align: "end" },
      ],
      expected: [
        { id: "progress", top: 0, height: 192 },
        { id: "thoughts", top: 200, height: 292 },
        { id: "model", top: 500, height: 50 },
      ],
    },
    {
      name: "pulls an over-pushed tail back inside the pane when the whole lane fits",
      inputs: [
        { id: "n1", startTop: 0, naturalHeight: 140, spanBottom: 100 },
        { id: "n2", startTop: 90, naturalHeight: 80, spanBottom: 300 },
        { id: "n3", startTop: 300, naturalHeight: 160, spanBottom: 380 },
      ],
      gap: 16,
      limit: 440,
      expected: [
        { id: "n1", top: 0, height: 140 },
        { id: "n2", top: 156, height: 108 },
        { id: "n3", top: 280, height: 160 },
      ],
    },
    {
      name: "keeps forward placement rather than overlapping notes when they cannot fit the pane",
      inputs: [
        { id: "n1", startTop: 0, naturalHeight: 140, spanBottom: 100 },
        { id: "n2", startTop: 90, naturalHeight: 80, spanBottom: 300 },
        { id: "n3", startTop: 300, naturalHeight: 160, spanBottom: 380 },
      ],
      gap: 16,
      limit: 300,
      expected: [
        { id: "n1", top: 0, height: 140 },
        { id: "n2", top: 156, height: 128 },
        { id: "n3", top: 300, height: 160 },
      ],
    },
    {
      name: "expands elastic slot contentMax into available corridor without pushing subsequent slots",
      inputs: [
        { id: "thoughts", startTop: 0, naturalHeight: 180, spanBottom: 900, elastic: true },
        { id: "progress", startTop: 500, naturalHeight: 60, spanBottom: 900 },
      ],
      gap: 24,
      limit: 900,
      expected: [
        { id: "thoughts", top: 0, height: 476, contentMax: 476 },
        { id: "progress", top: 500, height: 400 },
      ],
    },
    {
      name: "clamps elastic slot to base naturalHeight when next slot is packed tightly",
      inputs: [
        { id: "thoughts", startTop: 0, naturalHeight: 180, spanBottom: 900, elastic: true },
        { id: "model", startTop: 190, naturalHeight: 48, spanBottom: 238, align: "end" },
      ],
      gap: 24,
      limit: 900,
      expected: [
        { id: "thoughts", top: 0, height: 180, contentMax: 180 },
        { id: "model", top: 204, height: 48 },
      ],
    },
    {
      name: "allows last elastic slot to use extended limitBottom (footer air)",
      inputs: [{ id: "thoughts", startTop: 0, naturalHeight: 180, spanBottom: 1020, elastic: true }],
      gap: 24,
      limit: 1020,
      expected: [{ id: "thoughts", top: 0, height: 1020, contentMax: 1020 }],
    },
  ])("$name", ({ inputs, gap, limit, expected }) => {
    expect(solveLaneSlots(inputs, gap, limit)).toEqual(expected);
  });
});
