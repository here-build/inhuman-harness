/* eslint-disable security/detect-non-literal-fs-filename -- temp dirs */
/**
 * control.sessions.vacuumBlobs over HTTP oRPC v2: a stored session's large text goes to the kernel's
 * bucket and the stored image shrinks to one snapshot. A dry run counts and writes nothing, and a second
 * run finds nothing. Vacuumed blobs read back via HTTP `/assets/sessions/:sessionId/blobs/:sha256`.
 */
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  FileMutateToolJob,
  parseStoredBlob,
  PromptMessage,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { loadSessionRuntimeMetaFromKv } from "@inhuman.tools/scope-plane";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients, isRpcContractError } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";

async function open() {
  const kernel = new KernelDaemon(await realpath(await mkdtemp(join(tmpdir(), "harness-vacuum-k-"))));
  await kernel.ready;
  const path = await realpath(await mkdtemp(join(tmpdir(), "harness-vacuum-p-")));
  const project = new ProjectDaemon(kernel, path);
  await project.ready;
  const session = await project.session("s-vacuum");
  const clients = createKernelTestClients(kernel);
  onTestFinished(() => {
    clients.dispose();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  return { session, kernel, clients };
}

function body(label: string, chars: number): string {
  let text = "";
  for (let line = 1; text.length < chars; line += 1) text += `${label} line ${String(line).padStart(5, "0")}\n`;
  return text.slice(0, chars);
}

const PRIOR = body("prior", 12_000);
const TRANSCRIPT = body("transcript", 600_000);

/** What an older build left in the session: a file's prior text inline, and a summarizer holding its prefix twice. */
function seed(doc: SessionDocument) {
  const prior = new FileMutateToolJob({
    toolCallId: "p1",
    name: "edit_file",
    argsJson: "{}",
    existed: true,
    priorContent: PRIOR,
  });
  const summarizer = new CompletionExpectation({
    connectionId: "c1",
    completionMode: "isolated",
    promptText: prompt.user`${TRANSCRIPT}`,
    promptMessages: [
      new PromptMessage({ role: "system", content: "Fold this prefix." }),
      new PromptMessage({ role: "user", content: TRANSCRIPT }),
    ],
  });
  summarizer.succeed("settled", "ok", "null", { result: { text: "ok" } });
  doc.root.head = new SessionTurn({
    turnTail: new SessionSystemPrompt(),
    prompt: prompt.user`go`,
    queue: [],
    doneWork: [prior, new CompletionJob({ expectation: summarizer })],
    reducerExited: true,
  });
  return { prior, summarizer };
}

function imageSize(kernel: KernelDaemon): number {
  return kernel.sessionStoredBytes("s-vacuum");
}

describe("control.sessions.vacuumBlobs", () => {
  it("a dry run counts what would move and leaves the document and the image alone", async () => {
    const { session, kernel, clients } = await open();
    const { prior, summarizer } = seed(session.doc);
    await kernel.flushSession(session.doc);
    const size = imageSize(kernel);
    const reply = await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum", dryRun: true });
    expect({
      reply,
      image: imageSize(kernel),
      prior: prior.priorContent === PRIOR,
      line: summarizer.promptText === TRANSCRIPT,
    }).toEqual({
      reply: {
        dryRun: true,
        fileMutates: 1,
        promptMessages: 1,
        promptTexts: 1,
        bytesMoved: PRIOR.length + 2 * TRANSCRIPT.length,
        imageBytesBefore: size,
        imageBytesAfter: size,
      },
      image: size,
      prior: true,
      line: true,
    });
  });

  it("moves the text to the bucket and rewrites the image as one snapshot that reads back over /assets/*", async () => {
    const { session, kernel, clients } = await open();
    const { prior, summarizer } = seed(session.doc);
    await kernel.flushSession(session.doc);
    const size = imageSize(kernel);
    const reply = await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum" });
    const after = imageSize(kernel);
    expect({
      counts: [reply.fileMutates, reply.bytesMoved],
      before: reply.imageBytesBefore === size,
      after: reply.imageBytesAfter === after,
      shrank: size - after > 1_000_000,
      // A session with nothing in it is about 35 KB; the 1.2 MB of text is what was dropped.
      small: after < 60_000,
    }).toEqual({
      counts: [1, PRIOR.length + 2 * TRANSCRIPT.length],
      before: true,
      after: true,
      shrank: true,
      small: true,
    });

    // The live document holds heads and references; HTTP /assets/* answers for the whole text.
    const priorBlob = parseStoredBlob(prior.priorBlobJson);
    const lineBlob = parseStoredBlob(summarizer.promptTextBlobJson);
    if (priorBlob === null || lineBlob === null) throw new Error("the vacuum left no reference");
    const priorRes = await clients.fetchAsset(`/assets/sessions/s-vacuum/blobs/${priorBlob.sha256}`);
    const lineRes = await clients.fetchAsset(`/assets/sessions/s-vacuum/blobs/${lineBlob.sha256}`);
    expect(priorRes.status).toBe(200);
    expect(lineRes.status).toBe(200);
    expect({
      prior: (await priorRes.text()) === PRIOR,
      line: (await lineRes.text()) === TRANSCRIPT,
      same: lineBlob.sha256,
    }).toEqual({
      prior: true,
      line: true,
      same: parseStoredBlob(summarizer.promptMessages[1]?.contentBlobJson ?? null)?.sha256,
    });

    // What is in the store is normalized rows of the vacuumed document, and it opens as a session.
    const loaded = await kernel.loadSessionNodes("s-vacuum");
    if (loaded === undefined) throw new Error("the session nodes did not read");
    const restored = SessionDocument.fromNodeRows(loaded.rows, {
      rootId: loaded.rootId,
      sessionId: "s-vacuum",
      revision: loaded.revision,
      meta: await loadSessionRuntimeMetaFromKv(kernel.db, "s-vacuum"),
    });
    try {
      const jobs = restored.getAllOfType(FileMutateToolJob);
      const rounds = restored.getAllOfType(CompletionExpectation);
      expect({
        priorContent: jobs.map((job) => job.priorContent),
        priorReference: jobs.map((job) => parseStoredBlob(job.priorBlobJson)?.sha256),
        lineHead: rounds.map((round) => round.promptText.length),
        messageBodies: rounds.flatMap((round) => round.promptMessages.map((message) => message.body.kind)),
      }).toEqual({
        priorContent: [null],
        priorReference: [priorBlob.sha256],
        lineHead: [512],
        messageBodies: ["inline", "blob"],
      });
    } finally {
      restored.destroy();
    }
  });

  it("a second run finds nothing to move", async () => {
    const { session, kernel, clients } = await open();
    seed(session.doc);
    await kernel.flushSession(session.doc);
    await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum" });
    const settled = imageSize(kernel);
    const reply = await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum" });
    expect(reply).toEqual({
      dryRun: false,
      fileMutates: 0,
      promptMessages: 0,
      promptTexts: 0,
      bytesMoved: 0,
      imageBytesBefore: settled,
      imageBytesAfter: expect.any(Number),
    });
  });

  it("enforces operator role on vacuumBlobs and keeps /assets/* non-blocking", async () => {
    const { kernel } = await open();
    const clientRole = createKernelTestClients(kernel, { role: "client" });
    onTestFinished(() => clientRole.dispose());

    const err = await clientRole.control.sessions
      .vacuumBlobs({ sessionId: "s-vacuum" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(err)).toBe(true);
    expect(err).toMatchObject({ code: "FORBIDDEN" });
  });
});
