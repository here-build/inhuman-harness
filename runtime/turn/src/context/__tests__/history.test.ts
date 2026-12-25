/**
 * Same history fixtures as openai-compat viewWire, before vendor encoding.
 */
import { asSystemPrompt, prompt } from "@inhuman.tools/harness-commons";
import {
  AgentCallJob,
  FailureOutcome,
  CONTEXT_NEED_TOOL_NAME,
  CompletionExpectation,
  CompletionJob,
  ContextNeedToolJob,
  emitSystemPrompt,
  ProgrammaticJob,
  PromptMessage,
  responseCall,
  ResponseCall,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
  ToolCallJob,
  TurnApprovalNoteChunk,
  TurnPromptChunk,
  CompactJob,
  userAttachmentsJson,
  userVisualsJson,
} from "@inhuman.tools/harness-model";
import { describe, expect, it, onTestFinished } from "vitest";

import { CONTEXT_NEED_REMINDER } from "../../session/side-channel-reminder.js";
import {
  BACKGROUND_TOOL,
  IN_FLIGHT_TOOL,
  NO_TOOLS_SYSTEM,
  projectHistory,
  projectModelHistory,
  type HistoryMessage,
} from "../index.js";

function nativeCalls(...rows: Array<[id: string, name: string, args?: string]>) {
  return rows.map(([id, name, args]) => responseCall(id, name, args ?? "{}"));
}

function completion(
  promptText: string,
  extra?: {
    readonly connectionId?: string;
    readonly model?: string;
    readonly responseText?: string;
    readonly calls?: ReturnType<typeof nativeCalls>;
    readonly thought?: string;
    readonly thoughtEncrypted?: string;
  },
): CompletionExpectation {
  const node = new CompletionExpectation({
    connectionId: extra?.connectionId ?? "c1",
    ...(extra?.model === undefined ? {} : { model: extra.model }),
    promptText: prompt.user`${promptText}`,
  });
  if (extra?.responseText !== undefined) node.responseText = extra.responseText;
  if (extra?.calls !== undefined) node.setResponseCalls(extra.calls);
  if (extra?.thought !== undefined) node.responseThought = extra.thought;
  if (extra?.thoughtEncrypted !== undefined) node.responseReasoningEncrypted = extra.thoughtEncrypted;
  return node;
}

function toolCall(
  id: string,
  name: string,
  extra?: {
    readonly outcomeJson?: string;
    readonly background?: boolean;
    readonly humanApprove?: true | false | null;
    readonly regenerateable?: boolean;
  },
): SystemToolJob {
  return new SystemToolJob({
    toolCallId: id,
    name,
    argsJson: "{}",
    ...(extra?.outcomeJson === undefined ? {} : { outcomeJson: extra.outcomeJson }),
    ...(extra?.background === true ? { background: true } : {}),
    ...(extra?.regenerateable === true ? { regenerateable: true } : {}),
    ...(extra?.humanApprove === undefined ? {} : { humanApprove: extra.humanApprove }),
  });
}

function mount(
  turn: SessionTurn,
  ...cells: Array<CompletionExpectation | ToolCallJob | CompactJob | ProgrammaticJob | TurnApprovalNoteChunk>
): void {
  for (const cell of cells) {
    const row = cell instanceof CompletionExpectation ? new CompletionJob({ expectation: cell }) : cell;
    turn.enqueue(row);
    turn.doneWork.push(turn.queue.shift()!);
  }
}

function session(id: string, path = ""): SessionDocument {
  const doc = SessionDocument.create(id, path);
  onTestFinished(() => doc.destroy());
  return doc;
}

function history(
  id: string,
  cells: Array<CompletionExpectation | ToolCallJob | CompactJob | ProgrammaticJob | TurnApprovalNoteChunk>,
  extra?: {
    readonly systemNote?: string;
    readonly emitNote?: string;
    readonly constitution?: string;
    readonly path?: string;
    readonly echoEmptyThought?: boolean;
  },
): HistoryMessage[] {
  const doc = session(id, extra?.path ?? "");
  const last = cells.at(-1);
  if (!(last instanceof CompletionExpectation))
    throw new TypeError("history: last cell is not a CompletionExpectation");
  const tip = last;
  if (extra?.systemNote !== undefined) tip.systemNote = prompt.system`${extra.systemNote}`;
  const turn = new SessionTurn({
    // `Mode` is a fact the daemon stamps into the genesis env, not a live read of the root.
    turnTail: new SessionSystemPrompt({
      env: { Mode: "act" },
      ...(extra?.constitution === undefined ? {} : { constitution: asSystemPrompt(extra.constitution) }),
    }),
    prompt: prompt.user`q`,
    queue: [],
  });
  if (extra?.emitNote !== undefined)
    emitSystemPrompt(turn, {
      reason: "bots changed",
      note: prompt.system`${extra.emitNote}`,
    });
  mount(turn, ...cells);
  doc.root.head = turn;
  return [...projectModelHistory(tip, { echoEmptyThought: extra?.echoEmptyThought })];
}

describe("projectModelHistory", () => {
  it.each([
    {
      name: "assistant tool_calls plus matching role:tool",
      run: () => {
        const prior = completion("q", {
          calls: nativeCalls(["call_1", "read_file"]),
        });
        const job = toolCall("call_1", "read_file", {
          outcomeJson: JSON.stringify({ ok: true, text: "file-ok" }),
          humanApprove: false,
          regenerateable: true,
        });
        job.completed = true;
        return history("lineage-wire", [prior, job, completion("next")]).filter((row) => row.role !== "system");
      },
      want: () => [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          thought: "",
          toolCalls: [{ id: "call_1", name: "read_file", argsJson: "{}" }],
        },
        { role: "tool", toolCallId: "call_1", content: "file-ok" },
        { role: "user", content: "next" },
      ],
    },
    {
      name: "unresolved background emits running in background",
      run: () => {
        const prior = completion("q", {
          calls: nativeCalls(["call_1", "shell"]),
        });
        const job = toolCall("call_1", "shell", { background: true });
        return history("lineage-bg", [prior, job, completion("next")]).find((row) => row.role === "tool");
      },
      want: () => ({
        role: "tool",
        toolCallId: "call_1",
        content: BACKGROUND_TOOL,
      }),
    },
    {
      name: "unresolved foreground emits in-flight",
      run: () => {
        const prior = completion("q", {
          calls: nativeCalls(["call_1", "shell"]),
        });
        const job = toolCall("call_1", "shell");
        return history("lineage-inflight", [prior, job, completion("next")]).find((row) => row.role === "tool");
      },
      want: () => ({
        role: "tool",
        toolCallId: "call_1",
        content: IN_FLIGHT_TOOL,
      }),
    },
    {
      name: "strips context_need; need-only prior is an empty assistant shell",
      run: () => {
        const needArgs = JSON.stringify({ min_remaining_tokens: 8000 });
        const metaArgs = JSON.stringify({ current_turn_title: "Fix login" });
        const mixedPrior = completion("q", {
          calls: nativeCalls(
            ["n1", CONTEXT_NEED_TOOL_NAME, needArgs],
            ["r1", "read_file", JSON.stringify({ path: "a.ts" })],
            ["m1", "update_metadata", metaArgs],
          ),
        });
        const mixedNeed = new ContextNeedToolJob({
          triggersReactLoop: false,
          tapeHidden: true,
          toolCallId: "n1",
          name: CONTEXT_NEED_TOOL_NAME,
          argsJson: needArgs,
          outcomeJson: JSON.stringify({ ok: true }),
          completed: true,
        });
        const read = toolCall("r1", "read_file", {
          outcomeJson: JSON.stringify({ ok: true, text: "file-ok" }),
          humanApprove: true,
          regenerateable: true,
        });
        read.completed = true;
        read.args = { path: "a.ts" };
        const meta = toolCall("m1", "update_metadata", {
          outcomeJson: JSON.stringify({ ok: true }),
        });
        meta.completed = true;
        meta.args = { current_turn_title: "Fix login" };
        const mixed = history("lineage-need", [mixedPrior, mixedNeed, read, meta, completion("next")]);
        const shellPrior = completion("q", {
          calls: nativeCalls(["n1", CONTEXT_NEED_TOOL_NAME, needArgs]),
        });
        const shellNeed = new ContextNeedToolJob({
          triggersReactLoop: false,
          tapeHidden: true,
          toolCallId: "n1",
          name: CONTEXT_NEED_TOOL_NAME,
          argsJson: needArgs,
          outcomeJson: JSON.stringify({ ok: true }),
          completed: true,
        });
        const shell = history("lineage-need-only", [shellPrior, shellNeed, completion("next")]);
        return {
          mixedTools: mixed.filter((row) => row.role === "tool").map((row) => row.toolCallId),
          mixedNames: mixed.flatMap((row) => row.toolCalls?.map((call) => call.name) ?? []),
          shellAssistants: shell.filter((row) => row.role === "assistant"),
          shellTools: shell.filter((row) => row.role === "tool"),
        };
      },
      want: () => ({
        mixedTools: ["r1", "m1"],
        mixedNames: ["read_file", "update_metadata"],
        shellAssistants: [{ role: "assistant", content: "", thought: "" }],
        shellTools: [],
      }),
    },
    {
      name: "strips context_need and synthesizes empty tool pairing for update_metadata directly from responseCalls",
      run: () => {
        const needArgs = JSON.stringify({ min_remaining_tokens: 8000 });
        const metaArgs = JSON.stringify({ current_turn_title: "Fix login" });
        const mixedPrior = completion("q", {
          calls: [
            ...nativeCalls(
              ["n1", CONTEXT_NEED_TOOL_NAME, needArgs],
              ["r1", "read_file", JSON.stringify({ path: "a.ts" })],
              ["m1", "update_metadata", metaArgs],
            ),
            new ResponseCall({
              toolCallId: "m-bad",
              name: "update_metadata",
              argsJson: "not-json",
              dropReason: "invalid-json",
            }),
          ],
        });
        const read = toolCall("r1", "read_file", {
          outcomeJson: JSON.stringify({ ok: true, text: "file-ok" }),
          humanApprove: true,
          regenerateable: true,
        });
        read.completed = true;
        read.args = { path: "a.ts" };
        // No ToolCallJob exists for n1, m1, or m-bad.
        const mixed = history("declarative-wire", [mixedPrior, read, completion("next")]);
        const shellPrior = completion("q", {
          calls: nativeCalls(["n1", CONTEXT_NEED_TOOL_NAME, needArgs]),
        });
        const shell = history("declarative-need-only", [shellPrior, completion("next")]);
        return {
          mixedTools: mixed
            .filter((row) => row.role === "tool")
            .map((row) => ({ id: row.toolCallId, content: row.content })),
          mixedNames: mixed.flatMap((row) => row.toolCalls?.map((call) => [call.id, call.name, call.argsJson]) ?? []),
          shellAssistants: shell.filter((row) => row.role === "assistant"),
          shellTools: shell.filter((row) => row.role === "tool"),
        };
      },
      want: () => ({
        mixedTools: [
          { id: "r1", content: "file-ok" },
          { id: "m1", content: "" },
          { id: "m-bad", content: "" },
        ],
        mixedNames: [
          ["r1", "read_file", JSON.stringify({ path: "a.ts" })],
          ["m1", "update_metadata", JSON.stringify({ current_turn_title: "Fix login" })],
          ["m-bad", "update_metadata", "{}"],
        ],
        shellAssistants: [{ role: "assistant", content: "", thought: "" }],
        shellTools: [],
      }),
    },
    {
      name: "host systemNote is a system row on this round",
      run: () =>
        history("lineage-system-note", [completion("next")], {
          systemNote: "Call update_metadata in the same completion",
        })
          .filter((row) => row.role === "system")
          .map((row) => row.content),
      want: () => [NO_TOOLS_SYSTEM, "Mode: act", "Call update_metadata in the same completion"],
    },
    {
      name: "derivation.note is a later system row",
      run: () => {
        const chat = history("lineage-bot-note", [completion("next")], {
          constitution: "be brief",
          path: "/tmp/bot-note",
          emitNote: "new bot added: scout",
        });
        return chat.filter((row) => row.role === "system").map((row) => row.content);
      },
      want: () => [`be brief\n\n${NO_TOOLS_SYSTEM}`, "Workspace: /tmp/bot-note\nMode: act", "new bot added: scout"],
    },
    {
      name: "approval note is a user message after the tool result",
      run: () => {
        const prior = completion("q", {
          calls: nativeCalls(["call_1", "edit_file"]),
        });
        const job = toolCall("call_1", "edit_file", {
          outcomeJson: JSON.stringify({ ok: true, text: "wrote" }),
          humanApprove: true,
        });
        job.completed = true;
        job.approvalComment = "keep the export";
        const note = new TurnApprovalNoteChunk({
          leafId: "leaf-1",
          toolName: "edit_file",
          allowed: true,
          text: prompt.user`keep the export`,
        });
        const next = completion("next");
        next.messages = [note];
        return history("lineage-note", [prior, job, note, next]).filter((row) => row.role !== "system");
      },
      want: () => [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: null,
          thought: "",
          toolCalls: [{ id: "call_1", name: "edit_file", argsJson: "{}" }],
        },
        { role: "tool", toolCallId: "call_1", content: "wrote" },
        {
          role: "user",
          content: "The user allowed this tool use (edit_file) with this note:\n<note>\nkeep the export\n</note>",
        },
        { role: "user", content: "next" },
      ],
    },
  ])("$name", ({ run, want }) => {
    expect(run()).toEqual(want());
  });

  it("keeps the newest four pictures and names the older one", () => {
    const visuals = [1, 2, 3, 4, 5].map((n) => ({
      id: `pic-${n}`,
      mime: "image/png",
      width: 10 + n,
      height: 20,
      resizedFrom: n === 5 ? { width: 4000, height: 3000 } : null,
      sourcePath: n === 5 ? "shot.png" : null,
    }));
    const tip = new CompletionExpectation({ connectionId: "c1", promptText: prompt.user`see` });
    const doc = session("pics", "/work");
    doc.root.head = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`see`,
      visualsJson: userVisualsJson(visuals),
      queue: [new TurnPromptChunk(), new CompletionJob({ expectation: tip })],
    });
    const rows = [
      ...projectModelHistory(tip, {
        readVisual: (id) => (id === "pic-5" ? new Uint8Array([1, 2, 3]) : null),
      }),
    ];
    const user = rows.find((row) => row.role === "user");
    const content = user?.content;
    if (typeof content === "string" || content == null) throw new Error("expected picture parts");
    const texts = content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    const images = content.flatMap((part) => (part.type === "image" ? [part] : []));
    expect(texts[0]).toBe("see");
    expect(texts).toEqual([
      "see",
      "[Image #1 elided: image/png 11x20 — recall visual:pic-1]",
      // Still inside the cap, but the blob is missing: exactly one line, and no image part.
      "[Image #2 omitted: image/png, 12x20]",
      "[Image #3 omitted: image/png, 13x20]",
      "[Image #4 omitted: image/png, 14x20]",
      "[Image #5: image/png, 15x20, resized from 4000x3000, shot.png]",
    ]);
    expect(images.map((part) => part.id)).toEqual(["pic-5"]);
    expect(images[0]?.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });
});

it("the side-channel nag reaches the wire as a system row only, never a user row", () => {
  const rows = history("nag-role", [completion("next")], { systemNote: CONTEXT_NEED_REMINDER });
  const carrying = rows.filter((row) => String(row.content).includes("Call context_need"));
  expect(carrying.map((row) => row.role)).toEqual(["system"]);
  expect(
    rows.filter((row) => row.role === "user").some((row) => /next stretch|context_need/i.test(String(row.content))),
  ).toBe(false);
});

it("a systemNote is addressed to its own round: neither a buried nor a kept one replays", () => {
  const buried = completion("old", { responseText: "old work" });
  buried.systemNote = prompt.system`BURIED NAG`;
  const recent = completion("recent", { responseText: "recent work" });
  recent.messages = [buried];
  const kept = completion("kept", { responseText: "kept work" });
  kept.systemNote = prompt.system`KEPT NAG`;
  const tip = completion("next");
  tip.systemNote = prompt.system`TIP NAG`;
  const cutoff = new CompactJob({
    completed: true,
    standIn: completion("summary", { responseText: "the summary" }).responseText || "summary",
  });
  const systems = history("lineage-cutoff-nag", [buried, recent, cutoff, kept, tip])
    .filter((row) => row.role === "system")
    .map((row) => row.content)
    .join("\n");
  expect({
    buried: systems.includes("BURIED NAG"),
    kept: systems.includes("KEPT NAG"),
    tip: systems.includes("TIP NAG"),
  }).toEqual({ buried: false, kept: false, tip: true });
});

it("isolated assistant examples carry empty thought for the actor to encode", () => {
  const messages = [
    { role: "user" as const, content: "Example" },
    { role: "assistant" as const, content: "Answer" },
    { role: "user" as const, content: "Question" },
  ];
  const round = new CompletionExpectation({
    connectionId: "c1",
    completionMode: "isolated",
    promptMessages: messages.map((row) => new PromptMessage(row)),
  });
  round.responseThought = "not authored reasoning";
  expect([...projectModelHistory(round)]).toEqual([messages[0], { ...messages[1], thought: "" }, messages[2]]);
});

it("echoes encrypted reasoning only when connectionId and model match the tip while keeping plain thought", () => {
  const project = (id: string, tipExtra: { connectionId?: string; model?: string }) =>
    history(id, [
      completion("q", {
        connectionId: "c1",
        model: "gpt-5.4",
        responseText: "done",
        thought: "plain reasoning",
        thoughtEncrypted: "enc_blob_1",
      }),
      completion("next", tipExtra),
    ]).find((row) => row.role === "assistant");

  expect({
    sameEndpoint: project("enc-same", { connectionId: "c1", model: "gpt-5.4" }),
    differentModel: project("enc-diff-model", { connectionId: "c1", model: "gpt-5.3-codex" }),
    differentConnection: project("enc-diff-conn", { connectionId: "c2", model: "gpt-5.4" }),
  }).toEqual({
    sameEndpoint: {
      role: "assistant",
      content: "done",
      thought: "plain reasoning",
      thoughtEncrypted: "enc_blob_1",
    },
    differentModel: {
      role: "assistant",
      content: "done",
      thought: "plain reasoning",
    },
    differentConnection: {
      role: "assistant",
      content: "done",
      thought: "plain reasoning",
    },
  });
});

describe("bodies stored beside the document", () => {
  const SHA = "c".repeat(64);
  const OTHER = "d".repeat(64);
  const FULL = `${"Fold this conversation prefix.\n".repeat(400)}Emphasize: the open decisions.`;
  const HEAD = FULL.slice(0, 512);

  const storedBody = (sha256: string, text: string, head = text.slice(0, 512)) =>
    JSON.stringify({ sha256, bytes: Buffer.byteLength(text, "utf8"), mime: "text/plain", head });
  const reader =
    (objects: Record<string, string>) =>
    (sha256: string): Uint8Array | null =>
      sha256 in objects ? Buffer.from(objects[sha256]!, "utf8") : null;

  /** The summarizer's shape: a short system line and a user message whose body left the document. */
  function summarizer(): CompletionExpectation {
    return new CompletionExpectation({
      connectionId: "c1",
      completionMode: "isolated",
      promptMessages: [
        new PromptMessage({ role: "system", content: "Fold this conversation prefix into a snapshot." }),
        new PromptMessage({ role: "user", content: HEAD, contentBlobJson: storedBody(SHA, FULL) }),
      ],
    });
  }

  it("an isolated user message that is a blob projects the full text when readBlob serves it", () => {
    const asked: string[] = [];
    const serve = reader({ [SHA]: FULL });
    const rows = [
      ...projectModelHistory(summarizer(), {
        readBlob: (sha256) => {
          asked.push(sha256);
          return serve(sha256);
        },
      }),
    ];
    expect({ rows: rows.map((row) => [row.role, row.content === FULL ? "FULL" : row.content]), asked }).toEqual({
      rows: [
        ["system", "Fold this conversation prefix into a snapshot."],
        ["user", "FULL"],
      ],
      asked: [SHA],
    });
  });

  it("projects the head when the reader is missing, when it has nothing, and when it holds another blob", () => {
    const headOnly = [
      [...projectModelHistory(summarizer())],
      [...projectModelHistory(summarizer(), { readBlob: () => null })],
      [...projectModelHistory(summarizer(), { readBlob: reader({ [OTHER]: "unrelated" }) })],
    ].map((rows) => rows.map((row) => row.content));
    const system = "Fold this conversation prefix into a snapshot.";
    expect(headOnly).toEqual([
      [system, HEAD],
      [system, HEAD],
      [system, HEAD],
    ]);
  });

  it("never asks the reader for an inline message", () => {
    const asked: string[] = [];
    const round = new CompletionExpectation({
      connectionId: "c1",
      completionMode: "isolated",
      promptMessages: [new PromptMessage({ role: "user", content: "short" })],
    });
    const rows = [...projectModelHistory(round, { readBlob: (sha256) => (asked.push(sha256), null) })];
    expect({ rows: rows.map((row) => row.content), asked }).toEqual({ rows: ["short"], asked: [] });
  });

  it("reads multi-byte text and a byte-order mark back exactly", () => {
    const text = `\uFEFF${"héllo wörld 😀\n".repeat(700)}`;
    const round = new CompletionExpectation({
      connectionId: "c1",
      completionMode: "isolated",
      promptMessages: [
        new PromptMessage({ role: "user", content: text.slice(0, 512), contentBlobJson: storedBody(SHA, text) }),
      ],
    });
    const row = [...projectModelHistory(round, { readBlob: reader({ [SHA]: text }) })].at(0);
    expect(row?.content === text).toBe(true);
  });

  it("a session round's stored line that left is read back in full, for the tip and for a prior round", () => {
    const prior = new CompletionExpectation({
      connectionId: "c1",
      promptText: prompt.user`${HEAD}`,
      promptTextBlobJson: storedBody(SHA, FULL),
    });
    prior.responseText = "answered";
    const tip = new CompletionExpectation({
      connectionId: "c1",
      promptText: prompt.user`${HEAD}`,
      promptTextBlobJson: storedBody(OTHER, `${FULL} (again)`),
    });
    const doc = session("stored-line", "/work");
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`q`, queue: [] });
    mount(turn, prior, tip);
    doc.root.head = turn;
    const users = (readBlob?: (sha256: string) => Uint8Array | null) =>
      [...projectModelHistory(tip, readBlob === undefined ? {} : { readBlob })]
        .filter((row) => row.role === "user")
        .map((row) => row.content);
    expect({
      served: users(reader({ [SHA]: FULL, [OTHER]: `${FULL} (again)` })),
      missing: users(),
    }).toEqual({
      served: [FULL, `${FULL} (again)`],
      missing: [HEAD, HEAD],
    });
  });

  it("a session round's authored user messages join with a blank line, each read in full", () => {
    const tip = new CompletionExpectation({
      connectionId: "c1",
      promptMessages: [
        new PromptMessage({ role: "user", content: "first" }),
        new PromptMessage({ role: "user", content: HEAD, contentBlobJson: storedBody(SHA, FULL) }),
      ],
    });
    const doc = session("stored-messages", "/work");
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`q`, queue: [] });
    mount(turn, tip);
    doc.root.head = turn;
    const user = [...projectModelHistory(tip, { readBlob: reader({ [SHA]: FULL }) })].find(
      (row) => row.role === "user",
    );
    expect(user?.content === `first\n\n${FULL}`).toBe(true);
  });
});

describe("spawn briefs in caller history", () => {
  const brief = "PRIVATE_WORKER_BRIEF must stay only with the worker.";
  const omitted = { description: "Delegated work; enclosing program source omitted." };
  function spawn(id: string, extra: { background?: boolean; completed?: boolean } = {}): AgentCallJob {
    const agent = new AgentCallJob({
      toolCallId: id,
      name: "agent__ask",
      workerSessionId: "worker-1",
      argsJson: JSON.stringify({ spec: "implementer", description: "Fix draft recovery.", message: brief }),
      ...extra,
    });
    agent.registerJob(new ProgrammaticJob({ argsJson: JSON.stringify({ expr: brief }) }));
    return agent;
  }

  it.each([
    { name: "pending", background: false, failed: false, receipt: IN_FLIGHT_TOOL },
    { name: "background", background: true, failed: false, receipt: BACKGROUND_TOOL },
    { name: "failed", background: false, failed: true, receipt: "Worker connection failed" },
  ])(
    "replaces the brief on the first next request while preserving the $name receipt",
    ({ background, failed, receipt }) => {
      const agent = spawn("spawn-1", { background });
      if (failed) agent.settleResult(new FailureOutcome({ code: "error", message: receipt }));
      const output = history(`spawn-${background}-${failed}`, [
        completion("q", { calls: nativeCalls(["spawn-1", agent.name, JSON.stringify(agent.args)]) }),
        agent,
        completion("next"),
      ]);
      const text = output.flatMap((row) => (typeof row.content === "string" ? [row.content] : [])).join("\n");
      expect(output.flatMap((row) => row.toolCalls ?? []).some((call) => call.id === "spawn-1")).toBe(false);
      expect(output.some((row) => row.toolCallId === "spawn-1")).toBe(false);
      expect(text).toContain("[Historical tool call spawn-1: agent__ask]");
      expect(text).toContain('"description":"Fix draft recovery."');
      expect(text).toContain('"spec":"implementer"');
      expect(text).toContain('"workerSessionId":"worker-1"');
      expect(text).toContain(`[Historical tool result spawn-1: agent__ask]\n${receipt}`);
      expect(text).not.toContain(brief);
      expect(agent.speech).toBe(brief);
    },
  );

  it.each([false, true])(
    "replaces mixed nested source immediately, including wrappers (background=%s)",
    (background) => {
      const expr = `(define private "${brief}") (agent/ask 'implementer private)`;
      const read = toolCall("read", "read_file", { outcomeJson: '{"ok":true,"text":"non-agent receipt"}' });
      read.args = { path: "src/chat.ts" };
      read.completed = true;
      const nested = new ProgrammaticJob({
        toolCallId: "nested",
        argsJson: JSON.stringify({ expr }),
        children: [spawn("spawn")],
      });
      const program = new ProgrammaticJob({
        toolCallId: "program",
        background,
        argsJson: JSON.stringify({ expr }),
        children: [nested, read],
        completed: !background,
        outcomeJson: '{"ok":false,"text":"mixed program failed after read"}',
      });
      const wrapper = toolCall("wrapped", "scheme_repl", { background });
      wrapper.args = { expr };
      wrapper.registerJob(program);
      wrapper.completed = !background;
      wrapper.outcomeSnap = { ok: false, text: "mixed program failed after read" };
      const output = history(`mixed-${background}`, [
        completion("q", { calls: nativeCalls(["wrapped", "scheme_repl", JSON.stringify(wrapper.args)]) }),
        wrapper,
        completion("next"),
      ]);
      const text = output.flatMap((row) => (typeof row.content === "string" ? [row.content] : [])).join("\n");
      expect(output.flatMap((row) => row.toolCalls ?? []).some((call) => call.id === "wrapped")).toBe(false);
      expect(text).toContain("[Historical tool call wrapped: scheme_repl]");
      expect(text).toContain(omitted.description);
      for (const id of ["program", "nested", "spawn", "read"]) expect(text).toContain(`"id":"${id}"`);
      expect(text).toContain('"workerSessionId":"worker-1"');
      expect(text).toContain(JSON.stringify({ kind: "complete", json: JSON.stringify({ path: "src/chat.ts" }) }));
      expect(text).toContain(
        `[Historical tool result wrapped: scheme_repl]\n${background ? BACKGROUND_TOOL : "mixed program failed after read"}`,
      );
      expect(text).not.toContain(brief);
      expect([program.expr, nested.expr]).toEqual([expr, expr]);
    },
  );

  it("honors ordinary argument retention within a mixed program without changing receipt metadata", () => {
    const write = toolCall("mixed:write", "write_file");
    write.args = { path: "src/chat.ts", contents: "LONG_WRITE_BODY ".repeat(100) };
    write.retentionJson = JSON.stringify({
      kind: "tool.write",
      keep: [],
      leave: "stub",
      minChars: 0,
      onError: null,
      args: { keep: ["round"], leave: "stub", minChars: 0 },
    });
    const program = new ProgrammaticJob({
      toolCallId: "mixed",
      argsJson: JSON.stringify({ expr: brief }),
      children: [spawn("mixed:spawn"), write],
    });
    const output = history("mixed-retention", [
      completion("q", { calls: nativeCalls(["mixed", "scheme_repl", JSON.stringify(program.args)]) }),
      program,
      completion("middle"),
      completion("next"),
    ]);
    const text = JSON.stringify(output);
    expect(text.includes("LONG_WRITE_BODY")).toBe(false);
    expect(text.includes("src/chat.ts")).toBe(true);
    expect(text.includes(brief)).toBe(false);
    expect(text).not.toContain("[elided:");
  });

  it("keeps ordinary program source when no spawn was executed", () => {
    const args = { expr: '(read_file "src/chat.ts")' };
    const program = new ProgrammaticJob({ toolCallId: "ordinary", argsJson: JSON.stringify(args), completed: true });
    const output = history("ordinary-program", [
      completion("q", { calls: nativeCalls(["ordinary", "scheme_repl", JSON.stringify(args)]) }),
      program,
      completion("next"),
    ]);
    expect(output.flatMap((row) => row.toolCalls ?? []).find((row) => row.id === "ordinary")?.argsJson).toBe(
      JSON.stringify(args),
    );
  });

  it("exposes deprecated projectHistory alias pointing to projectModelHistory", () => {
    expect(projectHistory).toBe(projectModelHistory);
  });

  it("squeezes multi-form ProgrammaticJob parts individually with true context_recall offsets and preserves trailing short forms in spawn history", () => {
    const shortLead = "{:ok #t}";
    const bigMiddle = "M".repeat(6200);
    const shortTail = "{:after-big 42}";
    const ordinary = new ProgrammaticJob({
      toolCallId: "multi-form",
      argsJson: JSON.stringify({ expr: "(list 1 2 3)" }),
      outcomeJson: JSON.stringify({ ok: true, value: [shortLead, bigMiddle, shortTail] }),
      completed: true,
    });
    const out = history("multi-form-offsets", [
      completion("q", { calls: nativeCalls(["multi-form", "scheme_repl", JSON.stringify(ordinary.args)]) }),
      ordinary,
      completion("next"),
    ]);
    const toolRow = out.find((row) => row.role === "tool" && row.toolCallId === "multi-form");
    const expectedSecondOffset = shortLead.length + 1;
    const expectedNextOffset = expectedSecondOffset + 5000;
    const fullText = ordinary.resultText();
    expect(Array.isArray(toolRow?.content)).toBe(true);
    const parts = (toolRow?.content as readonly { readonly text: string }[]).map((part) => part.text);
    expect(parts[0]).toBe(shortLead);
    expect(parts[1]).toContain(`"offset":${expectedSecondOffset}`);
    expect(parts[1]).toContain(`next offset: ${expectedNextOffset}`);
    expect(fullText.slice(expectedNextOffset, expectedNextOffset + 5)).toBe("MMMMM");
    expect(fullText.slice(expectedSecondOffset + bigMiddle.length + 1)).toBe(shortTail);
    expect(parts[2]).toBe(shortTail);

    const spawnBearing = new ProgrammaticJob({
      toolCallId: "spawn-multi",
      argsJson: JSON.stringify({
        description: "Check workspace and ask quick-search",
        expr: '(agent/ask \'quick-search "secret brief")',
      }),
      outcomeJson: JSON.stringify({ ok: true, value: ["A".repeat(5500), "{:tail-survived #t}"] }),
      completed: true,
      children: [spawn("spawn-multi:inner")],
    });
    const spawnOut = history("spawn-multi-history", [
      completion("q", { calls: nativeCalls(["spawn-multi", "scheme_repl", JSON.stringify(spawnBearing.args)]) }),
      spawnBearing,
      completion("next"),
    ]);
    const spawnText = JSON.stringify(spawnOut);
    expect(spawnText).toContain("Check workspace and ask quick-search");
    expect(spawnText).toContain(omitted.description);
    expect(spawnText).toContain("{:tail-survived #t}");
    for (const row of spawnOut) {
      if (row.role === "assistant") {
        const content = typeof row.content === "string" ? row.content : JSON.stringify(row.content ?? "");
        expect(content).not.toContain("History abbreviation");
        expect(content).not.toContain("[Historical tool call");
      }
    }
  });

  it("caps total inline characters across a huge multi-form ProgrammaticJob while keeping exact recall offsets and trailing short forms", () => {
    const bigForms = Array.from({ length: 6 }, (_, index) => String(index).repeat(5200));
    const trailingShort = "{:done #t}";
    const hugeBatch = new ProgrammaticJob({
      toolCallId: "huge-batch",
      argsJson: JSON.stringify({ expr: "(many-reads)" }),
      outcomeJson: JSON.stringify({ ok: true, value: [...bigForms, trailingShort] }),
      completed: true,
    });
    const out = history("huge-batch-cap", [
      completion("q", { calls: nativeCalls(["huge-batch", "scheme_repl", JSON.stringify(hugeBatch.args)]) }),
      hugeBatch,
      completion("next"),
    ]);
    const toolRow = out.find((row) => row.role === "tool" && row.toolCallId === "huge-batch");
    const parts = (toolRow?.content as readonly { readonly text: string }[]).map((part) => part.text);
    // Forms 0..3 consume 4 * 5000 = 20_000 chars; forms 4..5 clamp to 600-char previews; trailing short stays intact.
    expect(parts[0]).toContain("shown 0–5000 of 5200");
    expect(parts[4]).toContain("shown 0–600 of 5200");
    expect(parts[5]).toContain("shown 0–600 of 5200");
    expect(parts[6]).toBe(trailingShort);
    const totalRendered = parts.reduce((sum, text) => sum + text.length, 0);
    expect(totalRendered).toBeLessThan(24_000);
  });
});

describe("user attachments projection", () => {
  it("projects metadata-only PDF attachments, inlined text via readAttachment/readBlob, and combined prompt + visual", () => {
    const pdfAtt = {
      id: "att-pdf-1",
      name: "report.pdf",
      mime: "application/pdf",
      size: 4096,
      kind: "pdf" as const,
      summary: "4 pages (1 scan page)",
    };
    const txtSha = "b".repeat(64);
    const txtAtt = {
      id: "att-txt-1",
      name: "notes.txt",
      mime: "text/plain",
      size: 13,
      kind: "text" as const,
      sha256: txtSha,
      meta: { encoding: "utf-8", inlined: true },
    };

    const doc = session("attachments", "/work");
    const tipOnlyAtt = completion("");
    const turn1 = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user``,
      attachmentsJson: userAttachmentsJson([pdfAtt, txtAtt]),
      doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: tipOnlyAtt })],
      queue: [],
    });
    doc.root.head = turn1;

    // 1. Attachment-only turn with inlined text served by readAttachment
    const rows1 = [
      ...projectModelHistory(tipOnlyAtt, {
        readAttachment: (id) => (id === txtAtt.id ? Buffer.from("hello from txt", "utf8") : null),
      }),
    ];
    const user1 = rows1.find((r) => r.role === "user");
    expect(typeof user1?.content).toBe("string");
    expect(user1?.content).toContain(
      '[Attachment id=att-pdf-1 name="report.pdf" kind=pdf mime=application/pdf size=4096 | 4 pages (1 scan page)]',
    );
    expect(user1?.content).toContain('<attachment id="att-txt-1" name="notes.txt">\nhello from txt\n</attachment>');

    // 2. Fallback to readBlob via sha256 when readAttachment returns null, plus combined text + visual
    const tipCombined = completion("analyze both");
    const visual = {
      id: "vis-1",
      mime: "image/png",
      width: 10,
      height: 10,
      resizedFrom: null,
      sourcePath: "chart.png",
    };
    const turn2 = new SessionTurn({
      turnTail: turn1,
      prompt: prompt.user`analyze both`,
      attachmentsJson: userAttachmentsJson([txtAtt]),
      visualsJson: userVisualsJson([visual]),
      doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: tipCombined })],
      queue: [],
    });
    doc.root.head = turn2;

    const rows2 = [
      ...projectModelHistory(tipCombined, {
        readBlob: (sha) => (sha === txtSha ? Buffer.from("blob text", "utf8") : null),
        readVisual: (id) => (id === "vis-1" ? Uint8Array.from([1, 2, 3]) : null),
      }),
    ];
    const user2 = rows2.findLast((r) => r.role === "user");
    expect(Array.isArray(user2?.content)).toBe(true);
    const parts = user2?.content as readonly { type: string; text?: string }[];
    expect(parts[0]?.type).toBe("text");
    expect(parts[0]?.text).toContain('<attachment id="att-txt-1" name="notes.txt">\nblob text\n</attachment>');
    expect(parts[0]?.text).toContain("analyze both");
    expect(parts.some((p) => p.type === "image")).toBe(true);
  });
});
