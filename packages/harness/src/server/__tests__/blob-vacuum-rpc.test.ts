/* eslint-disable security/detect-non-literal-fs-filename -- temp dirs */
/**
 * control.sessions.vacuumBlobs over HTTP oRPC v2: dry-run leaves the session untouched,
 * execution externalizes large text into the bucket and shrinks the stored image,
 * vacuumed blobs read back via `/assets/*` and restore cleanly, a second run is a no-op,
 * and client-role callers receive 403 FORBIDDEN.
 */
import { rmSync } from "node:fs";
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

function body(label: string, chars: number): string {
  let text = "";
  for (let line = 1; text.length < chars; line += 1) text += `${label} line ${String(line).padStart(5, "0")}\n`;
  return text.slice(0, chars);
}

const PRIOR = body("prior", 12_000);
const TRANSCRIPT = body("transcript", 600_000);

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

describe("control.sessions.vacuumBlobs", () => {
  it("supports dryRun, shrinks & externalizes to /assets/*, restores cleanly, is idempotent, and rejects role: client", async () => {
    const kernelRoot = await realpath(await mkdtemp(join(tmpdir(), "harness-vacuum-k-")));
    const projectPath = await realpath(await mkdtemp(join(tmpdir(), "harness-vacuum-p-")));
    const kernel = new KernelDaemon(kernelRoot);
    await kernel.ready;
    const project = new ProjectDaemon(kernel, projectPath);
    await project.ready;
    const session = await project.session("s-vacuum");
    const clients = createKernelTestClients(kernel);
    const clientRole = createKernelTestClients(kernel, { role: "client" });
    onTestFinished(() => {
      clientRole.dispose();
      clients.dispose();
      session[Symbol.dispose]();
      project[Symbol.dispose]();
      kernel[Symbol.dispose]();
      rmSync(projectPath, { recursive: true, force: true });
      rmSync(kernelRoot, { recursive: true, force: true });
    });

    const { prior, summarizer } = seed(session.doc);
    await kernel.flushSession(session.doc);
    const initialBytes = kernel.sessionStoredBytes("s-vacuum");
    const expectedMoved = PRIOR.length + 2 * TRANSCRIPT.length;

    // 1. Dry run reports exact counts without modifying document or stored image.
    const dryRunReply = await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum", dryRun: true });
    const dryRunState = {
      reply: dryRunReply,
      imageUnchanged: kernel.sessionStoredBytes("s-vacuum") === initialBytes,
      priorStillInline: prior.priorContent === PRIOR,
      promptStillInline: summarizer.promptText === TRANSCRIPT,
    };

    // 2. Real vacuum externalizes text, shrinks stored image, and serves blobs via /assets/*.
    const execReply = await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum" });
    const afterBytes = kernel.sessionStoredBytes("s-vacuum");
    const priorBlob = parseStoredBlob(prior.priorBlobJson);
    const lineBlob = parseStoredBlob(summarizer.promptTextBlobJson);
    if (priorBlob === null || lineBlob === null) throw new Error("the vacuum left no reference");

    const priorRes = await clients.fetchAsset(`/assets/sessions/s-vacuum/blobs/${priorBlob.sha256}`);
    const lineRes = await clients.fetchAsset(`/assets/sessions/s-vacuum/blobs/${lineBlob.sha256}`);

    const loaded = await kernel.loadSessionNodes("s-vacuum");
    if (loaded === undefined) throw new Error("the session nodes did not read");
    const restored = SessionDocument.fromNodeRows(loaded.rows, {
      rootId: loaded.rootId,
      sessionId: "s-vacuum",
      revision: loaded.revision,
      meta: await loadSessionRuntimeMetaFromKv(kernel.db, "s-vacuum"),
    });
    const restoredState = (() => {
      try {
        const jobs = restored.getAllOfType(FileMutateToolJob);
        const rounds = restored.getAllOfType(CompletionExpectation);
        return {
          priorContent: jobs.map((job) => job.priorContent),
          priorReference: jobs.map((job) => parseStoredBlob(job.priorBlobJson)?.sha256),
          lineHead: rounds.map((round) => round.promptText.length),
          messageBodies: rounds.flatMap((round) => round.promptMessages.map((message) => message.body.kind)),
        };
      } finally {
        restored.destroy();
      }
    })();

    // 3. Second run is a no-op; client role is rejected with 403 FORBIDDEN.
    const secondRunReply = await clients.control.sessions.vacuumBlobs({ sessionId: "s-vacuum" });
    const clientErr = await clientRole.control.sessions
      .vacuumBlobs({ sessionId: "s-vacuum" })
      .catch((error: unknown) => error);

    expect({
      dryRunState,
      exec: {
        counts: [execReply.fileMutates, execReply.bytesMoved],
        beforeMatches: execReply.imageBytesBefore === initialBytes,
        afterMatches: execReply.imageBytesAfter === afterBytes,
        shrankOver1Mb: initialBytes - afterBytes > 1_000_000,
        smallAfter: afterBytes < 60_000,
      },
      assets: {
        priorStatus: priorRes.status,
        lineStatus: lineRes.status,
        priorMatches: (await priorRes.text()) === PRIOR,
        lineMatches: (await lineRes.text()) === TRANSCRIPT,
        dedupedSha: lineBlob.sha256 === parseStoredBlob(summarizer.promptMessages[1]?.contentBlobJson ?? null)?.sha256,
      },
      restoredState,
      secondRunReply,
      clientForbidden: isRpcContractError(clientErr) ? clientErr.code : null,
    }).toEqual({
      dryRunState: {
        reply: {
          dryRun: true,
          fileMutates: 1,
          promptMessages: 1,
          promptTexts: 1,
          bytesMoved: expectedMoved,
          imageBytesBefore: initialBytes,
          imageBytesAfter: initialBytes,
        },
        imageUnchanged: true,
        priorStillInline: true,
        promptStillInline: true,
      },
      exec: {
        counts: [1, expectedMoved],
        beforeMatches: true,
        afterMatches: true,
        shrankOver1Mb: true,
        smallAfter: true,
      },
      assets: { priorStatus: 200, lineStatus: 200, priorMatches: true, lineMatches: true, dedupedSha: true },
      restoredState: {
        priorContent: [null],
        priorReference: [priorBlob.sha256],
        lineHead: [512],
        messageBodies: ["inline", "blob"],
      },
      secondRunReply: {
        dryRun: false,
        fileMutates: 0,
        promptMessages: 0,
        promptTexts: 0,
        bytesMoved: 0,
        imageBytesBefore: afterBytes,
        imageBytesAfter: expect.any(Number),
      },
      clientForbidden: "FORBIDDEN",
    });
  });
});
