// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiSlotRow } from "@inhuman.tools/harness-contract";
import {
  CompletionExpectation,
  CompletionJob,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { Tape } from "@inhuman.tools/harness-transcript";
import * as tapeRead from "@inhuman.tools/harness-transcript/tape-read";
import { observable, runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilePreviewProvider } from "../file-sidebar.js";

const seen = vi.hoisted(() => ({ texts: [] as string[] }));

vi.mock("remend", () => ({
  default: (text: string) => {
    seen.texts.push(text);
    return text;
  },
}));

vi.mock("../../client/context.js", () => ({
  useDial: () => state.dial,
}));

vi.mock("@inhuman.tools/harness-transcript/context", () => ({
  useTranscriptHost: () => state.dial,
}));

const state = vi.hoisted(() => ({
  dial: {
    link: null as { kind: string } | null,
    attaching: false,
    kernel: { root: { sessions: {} as Record<string, unknown> } },
    project: null,
    session: null as { root: SessionRoot } | null,
    follow: () => undefined,
    requestedTarget: { kind: "kernel" as const },
    readUiSlots: () => [] as readonly UiSlotRow[],
    get uiSlots(): readonly UiSlotRow[] {
      return this.readUiSlots();
    },
  },
}));

const uiSlotsBox = observable.box<readonly UiSlotRow[]>([], { deep: false });

function goalSlotRow(status: "active" | "exhausted", detail: string, revision: number): UiSlotRow {
  return {
    id: "s:turn_progress:goal",
    kernelId: "k",
    sessionId: "s",
    slotId: "turn_progress",
    ownerId: "goal",
    revision,
    nodeJson: JSON.stringify({ type: "status_item", label: "Goal", status, detail }),
    updatedAtMs: revision * 100,
  };
}

function completion(text: string): CompletionJob {
  const expectation = new CompletionExpectation({ connectionId: "test" });
  expectation.responseText = text;
  return new CompletionJob({ expectation });
}

function seat(turn: SessionTurn, jobs: readonly CompletionJob[]): void {
  for (const job of jobs) turn.pushChild(job);
}

describe("tape projection", () => {
  let container: HTMLDivElement;
  let view: Root;
  let release: (() => void) | null = null;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    seen.texts = [];
    state.dial.session = null;
    runInAction(() => {
      uiSlotsBox.set([]);
    });
    state.dial.readUiSlots = () => uiSlotsBox.get();
    container = document.createElement("div");
    document.body.append(container);
    view = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      view.unmount();
    });
    container.remove();
    release?.();
    release = null;
  });

  it("updates turn_progress ui_slots live without another completion and clears on rewind", async () => {
    const speech = completion("Working");
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [speech],
    });
    seat(turn, [speech]);
    const root = new SessionRoot({ sessionId: "s", path: "/tmp/web" });
    root.head = turn;
    const booted = SessionDocument.bootstrap(root);
    release = () => booted.destroy();
    state.dial.session = { root };
    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "s" }, createElement(Tape)));
    });
    expect(container.querySelector('[data-slot-id="turn_progress"]')).toBeNull();

    await act(async () => {
      runInAction(() => {
        uiSlotsBox.set([goalSlotRow("active", "1 loop left · Ship the sidebar", 1)]);
      });
    });
    expect(container.querySelector('[data-slot-id="turn_progress"]')?.textContent).toContain("Ship the sidebar");

    await act(async () => {
      runInAction(() => {
        uiSlotsBox.set([goalSlotRow("exhausted", "0 loops left · Ship the sidebar", 2)]);
      });
    });
    expect(container.querySelector('[data-slot-id="turn_progress"] [data-status="exhausted"]')).not.toBeNull();
    expect(container.querySelector('[data-slot-id="turn_progress"]')?.textContent).toContain("0 loops left");
    expect(container.textContent).toContain("Working");

    await act(async () => {
      runInAction(() => {
        uiSlotsBox.set([]);
      });
    });
    expect(container.querySelector('[data-slot-id="turn_progress"]')).toBeNull();
  });

  it("renders turn_progress ui_slots on a fresh session before any completion", async () => {
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), queue: [], doneWork: [] });
    const root = new SessionRoot({ sessionId: "s", path: "/tmp/web" });
    root.head = turn;
    runInAction(() => {
      uiSlotsBox.set([goalSlotRow("active", "2 loops left · Early goal", 1)]);
    });
    const booted = SessionDocument.bootstrap(root);
    release = () => booted.destroy();
    state.dial.session = { root };
    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "s" }, createElement(Tape)));
    });
    expect(container.querySelector('[data-slot-id="turn_progress"]')?.textContent).toContain("Early goal");
    expect(container.querySelector(".transcript-fresh")).not.toBeNull();
  });

  it("reparses only the speech whose text changed", async () => {
    const olderSpeech = completion("old");
    const stable = completion("stable");
    const growing = completion("growing");
    const older = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [olderSpeech],
      reducerExited: true,
    });
    const newer = new SessionTurn({
      turnTail: older,
      queue: [],
      doneWork: [stable, growing],
      reducerExited: true,
    });
    seat(older, [olderSpeech]);
    seat(newer, [stable, growing]);
    const root = new SessionRoot({ sessionId: "s", path: "/tmp/web" });
    root.head = newer;
    const booted = SessionDocument.bootstrap(root);
    release = () => {
      booted.destroy();
    };
    state.dial.session = { root };

    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "s" }, createElement(Tape)));
    });
    seen.texts = [];
    const projectUserTurn = vi.spyOn(tapeRead, "projectUserTurn");

    await act(async () => {
      runInAction(() => {
        growing.expectation.responseText = "growing more";
      });
    });

    expect(container.textContent).toContain("growing more");
    expect(container.textContent).toContain("old");
    expect(container.textContent).toContain("stable");
    expect(seen.texts).toEqual(["growing more"]);
    expect(projectUserTurn.mock.calls.map((call) => call[0])).toEqual([newer]);
  });
});
