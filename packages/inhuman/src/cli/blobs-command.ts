/**
 * `inhuman blobs vacuum | get`: move a stored session's large text into the kernel's blob bucket,
 * or read an immutable blob over HTTP `/assets/sessions/:sessionId/blobs/:sha256`.
 */
import { SHA256_HEX } from "@inhuman.tools/harness-model";
import { type KernelRpc, RestoreNotFound } from "@inhuman.tools/harness-sdk";
import { isRpcContractError } from "@inhuman.tools/rpc-core";
import { Command, Option } from "clipanion";

import { KernelCommand, type ShellContext } from "./context.js";
import { openKernelRpc } from "./kernel-client.js";

export class BlobsCommand extends KernelCommand {
  static paths = [["blobs"]];
  static usage = Command.Usage({
    category: "Blobs",
    description: "manage the large text stored beside session documents",
  });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman blobs");
    if (blocked !== undefined) return blocked;
    this.context.stderr.write("Specify a blobs command: vacuum, get\n");
    return 2;
  }
}

export class BlobsVacuumCommand extends KernelCommand {
  static paths = [["blobs", "vacuum"]];
  static usage = Command.Usage({
    category: "Blobs",
    description: "move a stored session's large text into the blob bucket",
    details: `
      A session written before large bodies left the document carries them in its stored image: a file's prior
      text, and the prompt of every summarizer it ran. This moves every such body over the inline limit into the
      blob bucket under the kernel folder, leaves a short head and a reference in its place, and rewrites the
      stored image as one snapshot. Nothing is lost: the wire and the shells read the references.

      A completion that is still running is skipped. Run it with --dry-run first to see what would move.
    `,
    examples: [
      ["Count what would move", "$0 blobs vacuum --session <id> --dry-run"],
      ["Vacuum one session", "$0 blobs vacuum --session <id>"],
    ],
  });

  session = Option.String("--session", { description: "session id", required: true });
  dryRun = Option.Boolean("--dry-run", false, { description: "count what would move; write nothing" });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman blobs vacuum");
    if (blocked !== undefined) return blocked;
    const { code } = await runBlobsVacuum(
      { kernel: this.kernelPath(), session: this.session, dryRun: this.dryRun },
      this.context,
    );
    return code;
  }
}

export class BlobsGetCommand extends KernelCommand {
  static paths = [["blobs", "get"]];
  static usage = Command.Usage({
    category: "Blobs",
    description: "fetch a session blob over HTTP /assets/sessions/:sessionId/blobs/:sha256",
    examples: [["Fetch one blob", "$0 blobs get --session <id> <sha256>"]],
  });

  session = Option.String("--session", { description: "session id", required: true });
  sha256 = Option.String({ name: "sha256" });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman blobs get");
    if (blocked !== undefined) return blocked;
    const { code } = await runBlobsGet(
      { kernel: this.kernelPath(), session: this.session, sha256: this.sha256 },
      this.context,
    );
    return code;
  }
}

export type BlobsVacuumArgv = {
  readonly kernel: string;
  readonly session: string;
  readonly dryRun: boolean;
};

export type BlobsGetArgv = {
  readonly kernel: string;
  readonly session: string;
  readonly sha256: string;
};

export type BlobsVacuumRpc = {
  readonly control: {
    readonly sessions: Pick<KernelRpc["control"]["sessions"], "vacuumBlobs">;
  };
  [Symbol.asyncDispose](): Promise<void>;
};

export type BlobsGetRpc = Pick<KernelRpc, "fetchAsset" | typeof Symbol.asyncDispose>;

export type BlobsDeps = {
  /** Open a kernel RPC client. Defaults to ensuring the daemon, then `Client.rpc`. */
  readonly open?: (kernel: string, phase: (label: string) => void) => Promise<BlobsVacuumRpc>;
};

export type BlobsGetDeps = {
  readonly open?: (kernel: string, phase: (label: string) => void) => Promise<BlobsGetRpc>;
};

/** What `control.sessions.vacuumBlobs` answers, as far as the printout reads it. */
type VacuumReply = {
  readonly dryRun: boolean;
  readonly fileMutates: number;
  readonly promptMessages: number;
  readonly promptTexts: number;
  readonly bytesMoved: number;
  readonly imageBytesBefore: number;
  readonly imageBytesAfter: number;
};

export async function runBlobsVacuum(
  args: BlobsVacuumArgv,
  streams: ShellContext,
  deps: BlobsDeps = {},
): Promise<{ code: number }> {
  const session = args.session.trim();
  if (session === "") {
    streams.writeErr("--session is required");
    return { code: 2 };
  }
  const open = deps.open ?? openDaemonRpc;
  try {
    await using rpc = await open(args.kernel, (label) => streams.stderr.write(`${label}\n`));
    const reply = vacuumReply(await rpc.control.sessions.vacuumBlobs({ sessionId: session, dryRun: args.dryRun }));
    streams.stdout.write(`${render(session, reply)}\n`);
    return { code: 0 };
  } catch (error) {
    streams.writeErr(isSessionNotFoundError(error) ? `session not found: ${session}` : error);
    return { code: 1 };
  }
}

export async function runBlobsGet(
  args: BlobsGetArgv,
  streams: ShellContext,
  deps: BlobsGetDeps = {},
): Promise<{ code: number }> {
  const session = args.session.trim();
  if (session === "") {
    streams.writeErr("--session is required");
    return { code: 2 };
  }
  const sha256 = args.sha256.trim().toLowerCase();
  if (!SHA256_HEX.test(sha256)) {
    streams.writeErr("sha256 must be a 64-character hex digest");
    return { code: 2 };
  }
  const open = deps.open ?? openDaemonRpc;
  try {
    await using rpc = await open(args.kernel, (label) => streams.stderr.write(`${label}\n`));
    const response = await rpc.fetchAsset(session, "blobs", sha256);
    if (!response.ok) {
      streams.writeErr(await readAssetError(response, sha256));
      return { code: 1 };
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    streams.stdout.write(bytes);
    return { code: 0 };
  } catch (error) {
    streams.writeErr(error);
    return { code: 1 };
  }
}

async function openDaemonRpc(kernel: string, phase: (label: string) => void): Promise<KernelRpc> {
  phase("connecting to daemon...");
  return openKernelRpc(kernel);
}

function isSessionNotFoundError(error: unknown): boolean {
  if (error instanceof RestoreNotFound) return true;
  if (typeof error !== "object" || error === null) return false;
  if (isRpcContractError(error) && "code" in error && error.code === "NOT_FOUND") return true;
  return "code" in error && error.code === "NOT_FOUND";
}

async function readAssetError(response: Response, sha256: string): Promise<string> {
  try {
    const body = (await response.json()) as { readonly error?: unknown };
    if (typeof body.error === "string" && body.error.trim() !== "") {
      return `${body.error}: ${sha256}`;
    }
  } catch {
    /* non-JSON body */
  }
  return `blob fetch failed (${response.status}): ${sha256}`;
}

function vacuumReply(value: unknown): VacuumReply {
  if (typeof value !== "object" || value === null) throw new Error("sessions.vacuumBlobs answered nothing");
  const record = value as Record<string, unknown>;
  const count = (key: keyof VacuumReply): number => {
    const found = record[key];
    if (typeof found !== "number" || !Number.isFinite(found)) {
      throw new TypeError(`sessions.vacuumBlobs: ${key} is missing`);
    }
    return found;
  };
  return {
    dryRun: record.dryRun === true,
    fileMutates: count("fileMutates"),
    promptMessages: count("promptMessages"),
    promptTexts: count("promptTexts"),
    bytesMoved: count("bytesMoved"),
    imageBytesBefore: count("imageBytesBefore"),
    imageBytesAfter: count("imageBytesAfter"),
  };
}

const grouped = (value: number): string => value.toLocaleString("en-US");

function megabytes(value: number): string {
  return `${(value / 1_000_000).toFixed(1)} MB`;
}

function render(session: string, reply: VacuumReply): string {
  const rows: Array<[label: string, value: string]> = [
    ["file prior texts", grouped(reply.fileMutates)],
    ["prompt messages", grouped(reply.promptMessages)],
    ["prompt lines", grouped(reply.promptTexts)],
    [reply.dryRun ? "would move" : "moved", `${megabytes(reply.bytesMoved)} (${grouped(reply.bytesMoved)} bytes)`],
    reply.dryRun
      ? ["stored image", `${megabytes(reply.imageBytesBefore)} (${grouped(reply.imageBytesBefore)} bytes), unchanged`]
      : [
          "stored image",
          `${megabytes(reply.imageBytesBefore)} -> ${megabytes(reply.imageBytesAfter)} (${grouped(reply.imageBytesBefore)} -> ${grouped(reply.imageBytesAfter)} bytes)`,
        ],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  return [
    `${reply.dryRun ? "dry run: " : ""}vacuum ${session}`,
    ...rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`),
  ].join("\n");
}
