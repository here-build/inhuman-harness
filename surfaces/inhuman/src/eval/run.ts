/**
 * Unattended eval client. Submits one request, watches that turn, never
 * writes `"allow"` for human approvals. Authorization stays in the daemon.
 */
import { randomUUID } from "node:crypto";

import { toSExprString } from "@here.build/arrival-serializer";
import {
  evalProgramOf,
  FileMutateToolJob,
  findEvalTurnByRequestId,
  parseStoredBlob,
  ProgrammaticJob,
  reactChunks,
  tapeCompletion,
  ToolCallJob,
  type BlobPeek,
  type EvalPermissionMode,
} from "@inhuman.tools/harness-model";
import { Client, ObservableAbortSignal } from "@inhuman.tools/harness-tui/sdk";
import {
  applyResolvedAgent,
  hasCliAgentFlags,
  resolveCliAgent,
  stampTermContinue,
  type CliAgentFlags,
  type ShellStreams,
} from "@inhuman.tools/harness-tui/sdk/launch";
import { formatIdentity, receiptPlainText, workCellFace } from "@inhuman.tools/harness-tui/sdk/text";
import { isRpcContractError } from "@inhuman.tools/rpc";
import { autorun, observable, runInAction, when } from "mobx";

import { visitEvalProgress } from "./progress.js";

export type EvalPrintFormat = "scheme" | "json";

export type EvalRunOpts = {
  readonly kernel: string;
  readonly project: string;
  readonly expr: string;
  readonly source?: string;
  readonly sourcePath?: string;
  readonly policy: EvalPermissionMode;
  readonly format: EvalPrintFormat;
  readonly agent?: CliAgentFlags;
  readonly streams: ShellStreams;
  /** Start or attach the daemon. The launcher owns that; the shell only asks. */
  readonly ensure: (kernel: string, options?: { readonly restart?: boolean }) => Promise<void>;
};

export async function runEval(opts: EvalRunOpts): Promise<number> {
  const requestId = randomUUID();
  const cancel = new AbortController();
  const abandon = new AbortController();
  const abandoned = ObservableAbortSignal.from(abandon.signal);
  const emitted = new Set<string>();
  const deniedApprovals = new Set<string>();
  const blobTexts = observable.map<string, string | null>([], { deep: false });
  const blobInFlight = new Map<string, Promise<void>>();
  let session: Client | undefined;
  let cancelAcked = false;
  let cancelSending = false;
  let stopWatch: (() => void) | undefined;
  let stopApprovals: (() => void) | undefined;
  let disposeAbandon: (() => void) | undefined;
  let leaving = false;

  const hydrateBlob = (sha256: string): void => {
    const active = session;
    if (leaving || active == null || active.lost || blobTexts.has(sha256) || blobInFlight.has(sha256)) return;
    const task = (async () => {
      try {
        const res = await active.fetchAsset(active.sessionId, "blobs", sha256);
        const text = res.ok ? await res.text() : null;
        runInAction(() => {
          blobTexts.set(sha256, text);
        });
      } catch {
        runInAction(() => {
          blobTexts.set(sha256, null);
        });
      } finally {
        blobInFlight.delete(sha256);
      }
    })();
    blobInFlight.set(sha256, task);
  };

  const blobs: BlobPeek = {
    peek: (sha256) => blobTexts.get(sha256) ?? null,
    want: (sha256) => hydrateBlob(sha256),
  };

  const emit = (work: ProgrammaticJob | ToolCallJob, indent: boolean): void => {
    const sealed =
      work.completed || (work instanceof ToolCallJob && work.receiptJson != null && work.receiptJson !== "");
    if (!sealed || emitted.has(work.uuid)) return;
    if (work instanceof FileMutateToolJob && work.priorBlobJson != null) {
      const ref = parseStoredBlob(work.priorBlobJson);
      if (ref != null && !blobTexts.has(ref.sha256)) {
        blobs.want(ref.sha256);
        return;
      }
    }
    emitted.add(work.uuid);
    const face = workCellFace(work, indent ? "inner" : "cell", indent, true, "", undefined, blobs);
    const pad = indent ? "  " : "";
    const width = Math.max(8, (opts.streams.stderr.columns || opts.streams.stdout.columns || 80) - pad.length);
    const line = face.pretty
      ? face.status === ""
        ? face.object
        : `${face.object}  ${face.status}`
      : formatIdentity({ name: face.name, object: face.object, status: face.status }, width, face.pathShaped);
    const parts = [`${pad}${line}`];
    if (face.pretty && face.caption !== "") parts.push(`${pad}${face.caption}`);
    if (face.receipt.kind === "diff") {
      parts.push(`${pad}${face.receipt.path}`, `${pad}${face.receipt.old}`, `${pad}${face.receipt.new}`);
    } else {
      const body = receiptPlainText(face.receipt);
      if (body !== "") {
        if (body.startsWith("unknown recipe") && session != null) {
          const recipes = Object.keys(session.kernelView?.bots ?? {}).sort();
          parts.push(
            recipes.length > 0
              ? `${pad}${body} (available: ${recipes.join(", ")})`
              : `${pad}${body} (no custom bots authored; try built-in bots such as general or explore)`,
          );
        } else {
          parts.push(`${pad}${body}`);
        }
      }
    }
    opts.streams.stderr.write(`${parts.join("\n")}\n`);
  };

  const flushCancel = (): void => {
    const pump = session;
    if (leaving || cancelAcked || cancelSending || pump == null || pump.lost || !cancel.signal.aborted) {
      return;
    }
    cancelSending = true;
    void pump.control.sessions.cancelEval({ sessionId: pump.sessionId, requestId }).then(
      () => {
        cancelAcked = true;
        cancelSending = false;
        return undefined;
      },
      (error: unknown) => {
        cancelSending = false;
        if (leaving || pump.lost || isRpcContractError(error) || abandoned.aborted) return undefined;
        flushCancel();
        return undefined;
      },
    );
  };

  const onSignal = (): void => {
    if (!abandoned.aborted) abandon.abort();
    cancel.abort();
    // Exit without waiting on the socket. A blocked tool keeps the daemon from
    // reading, and the send itself then never returns.
    opts.streams.stderr.write("cancellation unconfirmed; execution may still be running\n");
    process.exit(1);
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await opts.ensure(opts.kernel);
    let started: Client;
    if (hasCliAgentFlags(opts.agent ?? {})) {
      await using handle = await Client.kernel(opts.kernel, { projectionOnlyScope: true });
      const resolved = await resolveCliAgent(handle, opts.agent ?? {});
      if (!resolved.ok) {
        opts.streams.writeErr(resolved.error);
        return 1;
      }
      started = await Client.start(opts.kernel, opts.project, undefined, { projectionOnlyScope: true });
      session = started;
      await applyResolvedAgent(started, resolved.agent);
    } else {
      started = await Client.start(opts.kernel, opts.project, undefined, { projectionOnlyScope: true });
      session = started;
    }
    await stampTermContinue(opts.kernel, process.env, started.sessionRoot);
    opts.streams.stderr.write(`connect later with --resume ${started.sessionId}\n`);
    stopWatch = autorun(() => {
      const turn = findEvalTurnByRequestId(started.sessionRoot, requestId);
      if (turn == null) return;
      for (const chunk of reactChunks(turn)) {
        const completion = tapeCompletion(chunk);
        if (completion != null) {
          const text = completion.responseText.trim();
          if (!completion.isDone || text === "" || emitted.has(completion.uuid)) continue;
          emitted.add(completion.uuid);
          opts.streams.stderr.write(`${text}\n`);
          continue;
        }
        if (chunk instanceof ProgrammaticJob) {
          visitEvalProgress(chunk, (id, line) => {
            if (emitted.has(id)) return;
            emitted.add(id);
            opts.streams.stderr.write(`${line}\n`);
          });
          for (const inner of chunk.toolCalls) emit(inner, true);
          emit(chunk, false);
          continue;
        }
        if (chunk instanceof ToolCallJob) emit(chunk, false);
      }
    });
    stopApprovals = autorun(() => {
      const turn = findEvalTurnByRequestId(started.sessionRoot, requestId);
      if (turn == null) return;
      for (const row of started.pendingApprovals.list) {
        if (row.turnId !== turn.uuid || deniedApprovals.has(row.approvalId)) continue;
        deniedApprovals.add(row.approvalId);
        void started.runtime.approvals
          .decide({
            sessionId: started.sessionId,
            approvalId: row.approvalId,
            decision: "deny",
            comment: "unattended eval cannot prompt for approval",
          })
          .catch(() => undefined);
      }
    });
    const evalTurnFailed = (): boolean => {
      const turn = findEvalTurnByRequestId(started.sessionRoot, requestId);
      if (turn == null) return false;
      for (const chunk of reactChunks(turn)) {
        if (chunk instanceof ToolCallJob && chunk.classifierAbstain != null && !chunk.completed) return true;
        if (
          chunk instanceof ProgrammaticJob &&
          chunk.toolCalls.some((inner) => inner.classifierAbstain != null && !inner.completed)
        )
          return true;
      }
      return false;
    };
    if (cancel.signal.aborted) {
      flushCancel();
      return 1;
    }

    const admitted = await Promise.race([
      started.control.sessions.eval({
        sessionId: started.sessionId,
        requestId,
        expr: opts.expr,
        policy: opts.policy,
        ...(opts.source != null ? { source: opts.source } : {}),
        ...(opts.sourcePath != null ? { sourcePath: opts.sourcePath } : {}),
      }),
      new Promise<void>((resolve) => {
        disposeAbandon = when(
          () => abandoned.aborted,
          () => resolve(),
        );
      }),
    ]);
    if (abandoned.aborted || cancel.signal.aborted || admitted === undefined) return 1;
    if (admitted.ok !== true) {
      if (!cancel.signal.aborted) opts.streams.writeErr(admitted.text || admitted.code || "eval failed");
      return 1;
    }
    if (cancel.signal.aborted) flushCancel();
    await when(() => {
      if (abandoned.aborted || started.lost) return true;
      const turn = findEvalTurnByRequestId(started.sessionRoot, requestId);
      if (turn == null) return false;
      if (turn.cancelRequested || turn.cancelled) return true;
      return evalProgramOf(turn)?.completed === true || evalTurnFailed();
    });
    if (started.lost) {
      if (!abandoned.aborted) await when(() => abandoned.aborted);
      return 1;
    }
    if (blobInFlight.size > 0) {
      await Promise.allSettled(blobInFlight.values());
    }
    if (cancel.signal.aborted || abandoned.aborted) return 1;
    const turn = findEvalTurnByRequestId(started.sessionRoot, requestId);
    if (turn == null) return 1;
    const snap = evalProgramOf(turn)?.outcomeSnap;
    if (snap == null || !snap.ok || !("value" in snap) || !Array.isArray(snap.value)) return 1;
    if (opts.format === "json") {
      if (typeof snap.jsonError === "string" && snap.jsonError !== "") {
        opts.streams.writeErr(snap.jsonError);
        return 1;
      }
      if ("json" in snap) {
        opts.streams.stdout.write(`${JSON.stringify(snap.json)}\n`);
        return 0;
      }
    }
    if (snap.value.length === 0) return 0;
    const last = snap.value.at(-1);
    const line =
      opts.format === "json"
        ? `${JSON.stringify(last)}\n`
        : typeof last === "string"
          ? `${last}\n`
          : `${toSExprString(last)}\n`;
    opts.streams.stdout.write(line);
    return 0;
  } catch (error) {
    // A lost daemon cannot acknowledge cancellation. Keep the process around
    // for the explicit second interrupt so the caller gets the unconfirmed
    // cancellation warning instead of silently exiting on socket loss.
    if (session?.lost === true || isSocketFailure(error)) {
      if (!abandoned.aborted) await when(() => abandoned.aborted);
      return 1;
    }
    if (cancel.signal.aborted || abandoned.aborted) return 1;
    opts.streams.writeErr(error);
    return 1;
  } finally {
    leaving = true;
    disposeAbandon?.();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    stopApprovals?.();
    stopWatch?.();
    if (session != null && (session.lost || (!cancel.signal.aborted && !abandoned.aborted))) {
      await session[Symbol.asyncDispose]();
    }
  }
}

function isSocketFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === "rpc: socket closed") return true;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  return code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ENOENT" || code === "EPIPE";
}
