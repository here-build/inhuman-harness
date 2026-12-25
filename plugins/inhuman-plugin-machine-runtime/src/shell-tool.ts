/**
 * Host-registered `shell` tool. Same catalog path as the FS tools; catalog
 * class is `effect`. Permission is name-keyed — not workspace auto-classes.
 *
 * Runs `/bin/sh -c`. Keeps a last-N tail for the model and live peek, spills
 * overflow lazily to `<tmpdir>/harness-shell/<session>/<call>.log` up to
 * MAX_SHELL_SPILL_BYTES, and reports stdout and stderr separately.
 */
import { spawn } from "node:child_process";
import { chmodSync, createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  cancelOutcomeText,
  DEFAULT_SHELL_TAIL_BYTES,
  isTimeoutAbortReason,
  parseShellTailBytes,
} from "@inhuman.tools/harness-model";
import { optionalDescription } from "@inhuman.tools/harness-model/schemas";
import { InhumanTool } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import { resolveInRoot, ToolError } from "./dist-tools.js";
import { parseSandboxMode, type SandboxMode, wrapCommandWithSandbox } from "./sandbox.js";
import { toolResultSchema } from "./tool-result.js";

/** Wire name. Catalog class is `effect`. */
const SHELL_TOOL_NAME = "shell";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 600_000;
export const MAX_SHELL_SPILL_BYTES = 10 * 1024 * 1024;

export type ShellTailFrame = {
  readonly text: string;
  readonly totalBytes: number;
};

export type ShellResult = {
  readonly ok: boolean;
  readonly text?: string;
  readonly value: {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated?: boolean;
    readonly totalBytes?: number;
    readonly job_id?: string;
  };
};

function requireRoot(ctx: { readonly root?: string }): string {
  const root = ctx.root;
  if (root == null || root === "") throw new TypeError("ctx.root string required");
  return root;
}

class TailBuffer {
  #chunks: Buffer[] = [];
  #head = 0;
  #size = 0;
  total = 0;

  constructor(readonly max: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.max <= 0 || chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    while (this.#chunks.length - this.#head > 1 && this.#size - (this.#chunks[this.#head]?.length ?? 0) >= this.max) {
      const dropped = this.#chunks[this.#head++];
      if (dropped !== undefined) this.#size -= dropped.length;
    }
    if (this.#head > 64 && this.#head * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#head);
      this.#head = 0;
    }
  }

  rawBuffer(): Buffer {
    if (this.#size === 0) return Buffer.alloc(0);
    return Buffer.concat(this.#head === 0 ? this.#chunks : this.#chunks.slice(this.#head));
  }

  text(): string {
    if (this.max <= 0 || this.#size === 0) return "";
    const combined = Buffer.concat(this.#head === 0 ? this.#chunks : this.#chunks.slice(this.#head));
    const slice = combined.length <= this.max ? combined : combined.subarray(combined.length - this.max);
    return slice.toString("utf8");
  }
}

function tailComment(kept: number, total: number, extra?: string): string | undefined {
  if (total <= kept && extra === undefined) return undefined;
  const cutoff =
    total > kept
      ? `tailed last ${kept} of ${total} bytes; earlier output not in context`
      : extra === undefined
        ? undefined
        : `${total} bytes`;
  const bits = [extra, cutoff].filter((part) => part !== undefined && part !== "");
  if (bits.length === 0) return undefined;
  return `…[${bits.join("; ")}]`;
}

function formatTailedStream(text: string, total: number, extra?: string): string {
  const kept = Buffer.byteLength(text, "utf8");
  const comment = tailComment(kept, total, extra);
  return comment === undefined ? text : text === "" ? comment : `${text}\n${comment}`;
}

function safePathSegment(raw: string | undefined, fallback: string): string {
  if (raw === undefined || raw === "") return fallback;
  const cleaned = raw.replaceAll(/[^\w.-]/g, "_");
  if (cleaned === "" || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

export function shellSpillDir(sessionId: string): string {
  return path.join(tmpdir(), "harness-shell", safePathSegment(sessionId, "anon"));
}

export async function cleanupSessionShellSpills(sessionId: string): Promise<void> {
  if (sessionId.trim() === "") return;
  await rm(shellSpillDir(sessionId), { recursive: true, force: true });
}

function openSpillStream(
  sessionId: string | undefined,
  toolCallId: string | undefined,
  onError: () => void,
): WriteStream | undefined {
  const baseDir = path.join(tmpdir(), "harness-shell");
  const dir = shellSpillDir(sessionId ?? "anon");
  const id = safePathSegment(toolCallId, `${process.pid}-${Date.now()}`);
  const file = path.join(dir, `${id}.log`);
  try {
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(baseDir, 0o700);
    } catch {
      /* best effort if shared tmp parent is not owned by us */
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    const stream = createWriteStream(file, { flags: "a", mode: 0o600 });
    stream.once("open", () => {
      try {
        chmodSync(file, 0o600);
      } catch {
        /* best effort */
      }
    });
    stream.on("error", () => {
      onError();
    });
    return stream;
  } catch {
    return undefined;
  }
}

function shellAbortText(reason: unknown, timeoutMs: number): string {
  const text = cancelOutcomeText(reason);
  if (text === "cancelled") return "cancelled";
  if (isTimeoutAbortReason(reason) && (text === "timed out" || /TimeoutError/i.test(text))) {
    return `timed out after ${timeoutMs}ms`;
  }
  return text;
}

export type ShellCtx = {
  readonly root: string;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly toolCallId?: string;
  readonly tailBytes?: number;
  readonly maxSpillBytes?: number;
  readonly onTail?: (frame: ShellTailFrame) => void;
  readonly sandbox?: SandboxMode;
  readonly tmpDir?: string;
  readonly allowNetwork?: boolean;
  readonly extraWriteRoots?: readonly string[];
  readonly denyReadPaths?: readonly string[];
};

export async function runShell(
  input: {
    readonly command: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
  },
  ctx: ShellCtx,
): Promise<ShellResult> {
  const cwd = input.cwd === undefined ? ctx.root : await resolveInRoot(ctx.root, input.cwd);
  const st = await stat(cwd).catch((error: NodeJS.ErrnoException) => {
    ToolError.invariant(
      error.code !== "ENOENT",
      `shell cwd does not exist: ${input.cwd ?? "."} — drop cwd or pass a directory that exists`,
    );
    throw error;
  });
  ToolError.invariant(
    st.isDirectory(),
    `shell cwd is not a directory: ${input.cwd ?? "."} — pass a directory, or drop cwd`,
  );

  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = ctx.signal === undefined ? timeout : AbortSignal.any([ctx.signal, timeout]);
  const tailBytes = parseShellTailBytes(ctx.tailBytes ?? DEFAULT_SHELL_TAIL_BYTES);
  const maxSpillBytes = Math.max(0, ctx.maxSpillBytes ?? MAX_SHELL_SPILL_BYTES);

  const stdoutTail = new TailBuffer(tailBytes);
  const stderrTail = new TailBuffer(tailBytes);
  const liveTail = new TailBuffer(tailBytes);

  let spill: WriteStream | undefined;
  let spillAttempted = false;
  let spillBroken = false;
  let spillCapped = maxSpillBytes <= 0;
  let spillWritten = 0;

  const writeSpillBytes = (chunk: Buffer): void => {
    if (spill === undefined || spillBroken || spillCapped || chunk.length === 0) return;
    const remaining = maxSpillBytes - spillWritten;
    if (remaining <= 0) {
      spillCapped = true;
      spill.end();
      return;
    }
    if (chunk.length <= remaining) {
      spillWritten += chunk.length;
      spill.write(chunk);
      return;
    }
    spillWritten += remaining;
    spillCapped = true;
    spill.write(chunk.subarray(0, remaining));
    spill.write(`\n…[spill truncated at ${maxSpillBytes} bytes]\n`);
    spill.end();
  };

  const ensureSpillForChunk = (incoming: Buffer): void => {
    if (spillCapped || spillBroken) return;
    if (!spillAttempted) {
      if (liveTail.total + incoming.length <= tailBytes) return;
      spillAttempted = true;
      spill = openSpillStream(ctx.sessionId, ctx.toolCallId, () => {
        spillBroken = true;
        spill = undefined;
      });
      if (spill === undefined) {
        spillBroken = true;
        return;
      }
      const prefix = liveTail.rawBuffer();
      if (prefix.length > 0) writeSpillBytes(prefix);
    }
    writeSpillBytes(incoming);
  };

  const TAIL_PUBLISH_INTERVAL_MS = 50;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPublishedAt = 0;

  const publishNow = (): void => {
    if (publishTimer !== undefined) {
      clearTimeout(publishTimer);
      publishTimer = undefined;
    }
    if (ctx.onTail === undefined) return;
    lastPublishedAt = Date.now();
    ctx.onTail({ text: liveTail.text(), totalBytes: liveTail.total });
  };

  const schedulePublish = (): void => {
    if (ctx.onTail === undefined) return;
    const now = Date.now();
    if (lastPublishedAt === 0 || now - lastPublishedAt >= TAIL_PUBLISH_INTERVAL_MS) {
      publishNow();
      return;
    }
    if (publishTimer === undefined) {
      publishTimer = setTimeout(publishNow, TAIL_PUBLISH_INTERVAL_MS - (now - lastPublishedAt));
      publishTimer.unref();
    }
  };

  const sandboxMode: SandboxMode = ctx.sandbox ?? parseSandboxMode(process.env.INHUMAN_SHELL_SANDBOX) ?? "off";
  const wrapped = wrapCommandWithSandbox({
    mode: sandboxMode,
    command: input.command,
    workspaceRoot: ctx.root,
    tmpDir: ctx.tmpDir,
    allowNetwork: ctx.allowNetwork,
    extraWriteRoots: ctx.extraWriteRoots,
    denyReadPaths: ctx.denyReadPaths,
  });

  return await new Promise<ShellResult>((resolve, reject) => {
    const isPosix = process.platform !== "win32";
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let forceFinishTimer: ReturnType<typeof setTimeout> | undefined;

    const clearKillTimers = (): void => {
      if (killEscalationTimer !== undefined) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
      if (forceFinishTimer !== undefined) {
        clearTimeout(forceFinishTimer);
        forceFinishTimer = undefined;
      }
    };

    const closeSpill = async (): Promise<void> => {
      const active = spill;
      if (active === undefined || spillBroken) return;
      await new Promise<void>((_resolve) => {
        const settleSpill = (): void => {
          active.off("error", settleSpill);
          active.off("close", settleSpill);
          active.off("finish", settleSpill);
          _resolve();
        };
        if (active.writableFinished || active.closed) {
          _resolve();
          return;
        }
        active.once("error", settleSpill);
        active.once("close", settleSpill);
        active.once("finish", settleSpill);
        if (!active.writableEnded) active.end();
      });
    };

    let onAbort: (() => void) | undefined;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearKillTimers();
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
      publishNow();
      const extra = signal.aborted ? shellAbortText(signal.reason, timeoutMs) : undefined;
      const cancelled = extra === "cancelled";
      const timedOut = extra !== undefined && extra !== "cancelled";
      const stdoutText = stdoutTail.text();
      const stderrText = stderrTail.text();
      const stdoutKept = Buffer.byteLength(stdoutText, "utf8");
      const stderrKept = Buffer.byteLength(stderrText, "utf8");
      const totalBytes = stdoutTail.total + stderrTail.total;
      const result: ShellResult = {
        ok: !signal.aborted && exitCode === 0,
        ...(cancelled || timedOut ? { text: extra } : {}),
        value: {
          exitCode: signal.aborted ? null : exitCode,
          stdout: formatTailedStream(stdoutText, stdoutTail.total, extra),
          stderr: formatTailedStream(stderrText, stderrTail.total),
          truncated: stdoutTail.total > stdoutKept || stderrTail.total > stderrKept,
          totalBytes,
          ...(ctx.toolCallId !== undefined && ctx.toolCallId !== "" ? { job_id: ctx.toolCallId } : {}),
        },
      };
      void closeSpill().then(
        () => resolve(result),
        () => resolve(result),
      );
    };

    if (signal.aborted) {
      finish(null);
      return;
    }

    const child = spawn(wrapped.file, [...wrapped.args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: isPosix,
    });

    const killProcessTree = (sig: NodeJS.Signals): void => {
      const pid = child.pid;
      if (isPosix && pid !== undefined && pid > 0) {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // Process group may already be gone or not a group leader; fall back to direct child kill.
        }
      }
      try {
        child.kill(sig);
      } catch {
        /* already exited */
      }
    };

    const destroyStreams = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    onAbort = (): void => {
      killProcessTree("SIGTERM");
      killEscalationTimer = setTimeout(() => {
        killEscalationTimer = undefined;
        killProcessTree("SIGKILL");
        destroyStreams();
        forceFinishTimer = setTimeout(() => {
          forceFinishTimer = undefined;
          finish(null);
        }, 100);
        forceFinishTimer.unref();
      }, 150);
      killEscalationTimer.unref();
    };

    const ingest =
      (streamTail: TailBuffer) =>
      (chunk: Buffer): void => {
        ensureSpillForChunk(chunk);
        streamTail.push(chunk);
        liveTail.push(chunk);
        schedulePublish();
      };
    child.stdout?.on("data", ingest(stdoutTail));
    child.stderr?.on("data", ingest(stderrTail));
    child.on("error", (error) => {
      if (signal.aborted) {
        killProcessTree("SIGKILL");
        destroyStreams();
        finish(null);
        return;
      }
      clearKillTimers();
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
      reject(error);
    });
    child.on("close", (exitCode) => finish(exitCode));
    signal.addEventListener("abort", onAbort, { once: true });
  }).catch((error: unknown) => {
    if (spill !== undefined && !spill.writableEnded) {
      spill.end();
    }
    const extra = signal.aborted ? shellAbortText(signal.reason, timeoutMs) : "";
    ToolError.invariant(!signal.aborted, extra === "cancelled" ? "shell call cancelled" : `shell ${extra}`);
    throw error;
  });
}

function toolCallIdOf(ctx: { readonly invocation?: unknown }): string | undefined {
  const invocation = ctx.invocation;
  if (invocation === null || typeof invocation !== "object") return undefined;
  const id = (invocation as { toolCallId?: unknown }).toolCallId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export const shellTool = new InhumanTool({
  name: SHELL_TOOL_NAME,
  description:
    "Run a command through /bin/sh. Each call is a fresh shell — cwd and env do not persist. Prefer cwd over `cd dest && cmd`. Independent work: parallel shell calls. Sequential fail-fast: one call with &&. Requires confirmation, separately from file writes.",
  class: "effect",
  representation: "both",
  input: z.object({
    command: z.string().min(1).describe("The shell command to run."),
    cwd: z
      .preprocess((value) => (value === "" || value === null ? undefined : value), z.string().optional())
      .describe(
        "Working directory for this call. Relative to the project root (`./scripts`, `../bin`) or absolute (`/etc`). Prefer this over `cd dest &&`. Omitted or `.` is the project root.",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Optional per-call timeout in milliseconds. Defaults to 30000; capped at 600000."),
    description: optionalDescription("command"),
  }),
  output: toolResultSchema,
  run: (input, ctx) =>
    runShell(input, {
      root: requireRoot(ctx),
      signal: ctx.signal,
      sessionId: typeof ctx.sessionId === "string" ? ctx.sessionId : undefined,
      toolCallId: toolCallIdOf(ctx),
      tailBytes: typeof ctx.shellTailBytes === "number" ? ctx.shellTailBytes : undefined,
      onTail: typeof ctx.onTail === "function" ? (ctx.onTail as ShellCtx["onTail"]) : undefined,
      sandbox: parseSandboxMode(typeof ctx.sandbox === "string" ? ctx.sandbox : undefined),
      allowNetwork: typeof ctx.allowNetwork === "boolean" ? ctx.allowNetwork : undefined,
    }),
});
