/**
 * `inhuman blobs vacuum | get`: routing, usage failures, HTTP asset fetch, and the printout.
 */
import { Readable, Writable } from "node:stream";

import { expect, it } from "vitest";

import { run } from "../../bin.js";
import { runBlobsGet, runBlobsVacuum, type BlobsGetRpc, type BlobsVacuumRpc } from "../blobs-command.js";
import { ShellContext, type Streams } from "../context.js";
import { isEvalArgv, makeCli } from "../register.js";

function capture() {
  let stdout = "";
  let stderr = "";
  const streams: Streams = {
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as NodeJS.ReadStream,
    stdout: new Writable({
      write(chunk, _enc, cb) {
        stdout += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
    stderr: new Writable({
      write(chunk, _enc, cb) {
        stderr += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
  };
  return {
    streams,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function fakeVacuumClient(reply: unknown) {
  const calls: Array<{ method: string; input: unknown }> = [];
  let disposed = 0;
  const rpc: BlobsVacuumRpc = {
    control: {
      sessions: {
        vacuumBlobs: (input) => {
          calls.push({ method: "control.sessions.vacuumBlobs", input });
          return Promise.resolve(reply as never);
        },
      },
    },
    [Symbol.asyncDispose]: () => {
      disposed += 1;
      return Promise.resolve();
    },
  };
  return {
    calls,
    get disposed() {
      return disposed;
    },
    open: async (kernel: string, phase: (label: string) => void) => {
      phase("connecting to daemon...");
      calls.push({ method: "open", input: { kernel } });
      return rpc;
    },
  };
}

const MOVED = {
  dryRun: false,
  fileMutates: 12,
  promptMessages: 46,
  promptTexts: 23,
  bytesMoved: 11_502_183,
  imageBytesBefore: 15_933_834,
  imageBytesAfter: 412_660,
};

const SHA = "a".repeat(64);

it("routes blobs vacuum and blobs get with their flags", () => {
  const cli = makeCli();
  const ctx = new ShellContext(capture().streams);
  const routes = [
    { argv: ["blobs", "vacuum", "--session", "s1"], className: "BlobsVacuumCommand", session: "s1", dryRun: false },
    {
      argv: ["blobs", "vacuum", "--session", "s1", "--dry-run", "--kernel", "other"],
      className: "BlobsVacuumCommand",
      session: "s1",
      dryRun: true,
      kernel: "other",
    },
    {
      argv: ["blobs", "get", "--session", "s1", SHA],
      className: "BlobsGetCommand",
      session: "s1",
      sha256: SHA,
    },
    { argv: ["blobs"], className: "BlobsCommand" },
  ];
  expect(
    routes.map((row) => {
      const cmd = cli.process(row.argv, ctx);
      return Object.fromEntries(
        Object.entries(row).map(([key, want]) => [
          key,
          key === "argv" ? want : key === "className" ? cmd.constructor.name : Reflect.get(cmd, key),
        ]),
      );
    }),
  ).toEqual(routes);
  expect([
    isEvalArgv(["blobs", "vacuum", "--session", "s1"]),
    isEvalArgv(["blobs", "get", "--session", "s1", SHA]),
    isEvalArgv(["blobs"]),
  ]).toEqual([false, false, false]);
});

it("usage failures exit 2 on stderr", async () => {
  const rows = [
    { argv: ["blobs"], match: /Specify a blobs command/ },
    { argv: ["blobs", "vacuum"], match: /--session|Missing|required/i },
    { argv: ["blobs", "vacuum", "--session", "s1", "--model", "grok-4"], match: /Unsupported option name/ },
    { argv: ["blobs", "get", "--session", "s1"], match: /sha256|Not enough/i },
    { argv: ["blobs", "gc"], match: /gc|Command not found/i },
  ];
  const observed = [];
  for (const row of rows) {
    const cap = capture();
    const result = await run(row.argv, cap.streams);
    observed.push({ argv: row.argv, code: result.code, stderr: cap.stderr });
  }
  expect(observed).toEqual(rows.map((row) => ({ argv: row.argv, code: 2, stderr: expect.stringMatching(row.match) })));
});

it("asks control.sessions.vacuumBlobs to vacuum the session and prints counts", async () => {
  const cap = capture();
  const daemon = fakeVacuumClient(MOVED);
  const result = await runBlobsVacuum({ kernel: "/k", session: "s1", dryRun: false }, new ShellContext(cap.streams), {
    open: daemon.open,
  });
  expect({ result, calls: daemon.calls, disposed: daemon.disposed, stderr: cap.stderr, stdout: cap.stdout }).toEqual({
    result: { code: 0 },
    calls: [
      { method: "open", input: { kernel: "/k" } },
      { method: "control.sessions.vacuumBlobs", input: { sessionId: "s1", dryRun: false } },
    ],
    disposed: 1,
    stderr: "connecting to daemon...\n",
    stdout: [
      "vacuum s1",
      "  file prior texts  12",
      "  prompt messages   46",
      "  prompt lines      23",
      "  moved             11.5 MB (11,502,183 bytes)",
      "  stored image      15.9 MB -> 0.4 MB (15,933,834 -> 412,660 bytes)",
      "",
    ].join("\n"),
  });
});

it("a dry run passes dryRun: true and prints unchanged image size", async () => {
  const cap = capture();
  const daemon = fakeVacuumClient({ ...MOVED, dryRun: true, imageBytesAfter: MOVED.imageBytesBefore });
  const result = await runBlobsVacuum({ kernel: "/k", session: "s1", dryRun: true }, new ShellContext(cap.streams), {
    open: daemon.open,
  });
  expect({ result, call: daemon.calls.at(-1), stdout: cap.stdout }).toEqual({
    result: { code: 0 },
    call: { method: "control.sessions.vacuumBlobs", input: { sessionId: "s1", dryRun: true } },
    stdout: [
      "dry run: vacuum s1",
      "  file prior texts  12",
      "  prompt messages   46",
      "  prompt lines      23",
      "  would move        11.5 MB (11,502,183 bytes)",
      "  stored image      15.9 MB (15,933,834 bytes), unchanged",
      "",
    ].join("\n"),
  });
});

it("names a session when vacuumBlobs returns NOT_FOUND", async () => {
  const cap = capture();
  const result = await runBlobsVacuum(
    { kernel: "/k", session: "ghost", dryRun: false },
    new ShellContext(cap.streams),
    {
      open: () =>
        Promise.resolve({
          control: {
            sessions: {
              vacuumBlobs: () =>
                Promise.reject(Object.assign(new Error("unknown session ghost"), { code: "NOT_FOUND" })),
            },
          },
          [Symbol.asyncDispose]: () => Promise.resolve(),
        }),
    },
  );
  expect({ result, stdout: cap.stdout, stderr: cap.stderr }).toEqual({
    result: { code: 1 },
    stdout: "",
    stderr: "session not found: ghost\n",
  });
});

it("reports a daemon error and still disposes the client", async () => {
  const cap = capture();
  let disposed = 0;
  const result = await runBlobsVacuum({ kernel: "/k", session: "s1", dryRun: false }, new ShellContext(cap.streams), {
    open: () =>
      Promise.resolve({
        control: {
          sessions: {
            vacuumBlobs: () => Promise.reject(new Error("ENOSPC: the bucket refused a put")),
          },
        },
        [Symbol.asyncDispose]: () => {
          disposed += 1;
          return Promise.resolve();
        },
      }),
  });
  expect({ result, disposed, stderr: cap.stderr }).toEqual({
    result: { code: 1 },
    disposed: 1,
    stderr: "ENOSPC: the bucket refused a put\n",
  });
});

it("refuses a malformed vacuumBlobs reply", async () => {
  const cap = capture();
  const result = await runBlobsVacuum({ kernel: "/k", session: "s1", dryRun: false }, new ShellContext(cap.streams), {
    open: fakeVacuumClient({ dryRun: false, fileMutates: 1 }).open,
  });
  expect({ result, stdout: cap.stdout, stderr: cap.stderr }).toEqual({
    result: { code: 1 },
    stdout: "",
    stderr: "connecting to daemon...\nsessions.vacuumBlobs: promptMessages is missing\n",
  });
});

it("fetches session blobs over HTTP fetchAsset", async () => {
  const cap = capture();
  const fetched: Array<{ sessionId: string; kind: string; id: string }> = [];
  let disposed = 0;
  const client: BlobsGetRpc = {
    fetchAsset: (sessionId, kind, id) => {
      fetched.push({ sessionId, kind, id });
      return Promise.resolve(new Response("hello blob\n", { status: 200 }));
    },
    [Symbol.asyncDispose]: () => {
      disposed += 1;
      return Promise.resolve();
    },
  };
  const result = await runBlobsGet(
    { kernel: "/k", session: "s1", sha256: SHA.toUpperCase() },
    new ShellContext(cap.streams),
    { open: () => Promise.resolve(client) },
  );
  expect({ result, fetched, disposed, stdout: cap.stdout, stderr: cap.stderr }).toEqual({
    result: { code: 0 },
    fetched: [{ sessionId: "s1", kind: "blobs", id: SHA }],
    disposed: 1,
    stdout: "hello blob\n",
    stderr: "",
  });

  const missingCap = capture();
  const missingResult = await runBlobsGet(
    { kernel: "/k", session: "s1", sha256: SHA },
    new ShellContext(missingCap.streams),
    {
      open: () =>
        Promise.resolve({
          fetchAsset: () => Promise.resolve(Response.json({ error: "unknown blob" }, { status: 404 })),
          [Symbol.asyncDispose]: () => Promise.resolve(),
        }),
    },
  );
  expect({ code: missingResult.code, stderr: missingCap.stderr }).toEqual({
    code: 1,
    stderr: `unknown blob: ${SHA}\n`,
  });
});
