/**
 * `inhuman memory status | list | show | search | forget` CLI tests against an isolated temp Git workspace.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import {
  memoryDataDir,
  memoryWorkspaceId,
  openPgliteDriver,
  PostgresUniversalStore,
} from "@inhuman.tools/harness/server";
import { daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import { afterEach, describe, expect, it } from "vitest";

import { run } from "../../bin.js";
import type { Streams } from "../context.js";

const cleanupDirs: string[] = [];
const cleanupMemoryIds: string[] = [];

function capture(cwd: string) {
  let stdout = "";
  let stderr = "";
  const streams: Streams = {
    cwd,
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

afterEach(() => {
  while (cleanupMemoryIds.length > 0) {
    const id = cleanupMemoryIds.pop()!;
    rmSync(join(homedir(), ".harness", "memory", id.slice(0, 2), id), { recursive: true, force: true });
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("inhuman memory CLI", () => {
  it("supports status, list, search with Git drift detection, show, and forget", async () => {
    const rawWs = mkdtempSync(join(tmpdir(), "cli-mem-ws-"));
    const ws = realpathSync(rawWs);
    cleanupDirs.push(ws);

    spawnSync("git", ["init", "-q"], { cwd: ws });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: ws });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: ws });
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "config.ts"), "export const PORT = 9417;\n");
    spawnSync("git", ["add", "."], { cwd: ws });
    spawnSync("git", ["commit", "-m", "init", "-q"], { cwd: ws });

    const wsId = memoryWorkspaceId(ws);
    cleanupMemoryIds.push(wsId);

    const store = new PostgresUniversalStore(openPgliteDriver(memoryDataDir(ws)), {
      workspaceId: wsId,
      closeExecutorOnClose: true,
    });
    await store.bootstrap();
    const commitRow = await store.commit({
      requestId: "cli-req-1",
      inputDigest: "dig-1",
      contributionRevision: "rev-1",
      episode: {
        requestId: "cli-req-1",
        workspaceId: wsId,
        sourceDigest: "dig-1",
        slices: [
          {
            ref: {
              sessionId: "s1",
              turnId: "t1",
              completionId: "c1",
              entityId: "e1",
              field: "prompt",
              start: 0,
              end: 12,
            },
            text: "PORT is 9417",
            digest: "d-slice",
          },
        ],
      },
      notes: [
        {
          kind: "decision",
          priority: "high",
          summary: "Borealis listens on TCP port 9417",
          body: "src/config.ts exports PORT = 9417 for Borealis.",
          anchors: [{ path: "src/config.ts", symbol: "PORT", blobSha: "0000000000000000000000000000000000000000" }],
          citations: [
            {
              sessionId: "s1",
              turnId: "t1",
              completionId: "c1",
              entityId: "e1",
              field: "prompt",
              start: 0,
              end: 12,
            },
          ],
        },
      ],
    });
    await store.close();
    const noteId = commitRow.factIds[0]!;

    const statusOut = capture(ws);
    expect(await run(["memory", "status", "--json"], statusOut.streams)).toEqual({ code: 0 });
    expect(JSON.parse(statusOut.stdout)).toMatchObject({
      workspaceId: wsId,
      activeNotes: 1,
      episodes: 1,
    });

    const listOut = capture(ws);
    expect(await run(["memory", "list"], listOut.streams)).toEqual({ code: 0 });
    expect(listOut.stdout).toContain("Borealis listens on TCP port 9417");

    const searchOut = capture(ws);
    expect(await run(["memory", "search", "Borealis 9417"], searchOut.streams)).toEqual({ code: 0 });
    expect(searchOut.stdout).toContain("[drifted: src/config.ts]");

    const showOut = capture(ws);
    expect(await run(["memory", "show", noteId], showOut.streams)).toEqual({ code: 0 });
    expect(showOut.stdout).toContain("src/config.ts exports PORT = 9417");

    const forgetOut = capture(ws);
    expect(await run(["memory", "forget", noteId], forgetOut.streams)).toEqual({ code: 0 });
    expect(forgetOut.stdout).toContain(`Forgot memory note ${noteId}`);

    const listAfter = capture(ws);
    expect(await run(["memory", "list"], listAfter.streams)).toEqual({ code: 0 });
    expect(listAfter.stdout).toContain("No active memory notes.");
  });

  it("refuses direct open when daemon is live with postmaster.pid, and warns otherwise", async () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "cli-mem-daemon-ws-")));
    const kernelDir = realpathSync(mkdtempSync(join(tmpdir(), "cli-mem-daemon-k-")));
    cleanupDirs.push(ws, kernelDir);

    const wsId = memoryWorkspaceId(ws);
    cleanupMemoryIds.push(wsId);
    const dataDir = memoryDataDir(ws);
    const store = new PostgresUniversalStore(openPgliteDriver(dataDir), {
      workspaceId: wsId,
      closeExecutorOnClose: true,
    });
    await store.bootstrap();
    await store.close();

    const sock = daemonSocketPath(kernelDir);
    const server = createServer((conn) => conn.end());
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    try {
      // Case 1: daemon live + postmaster.pid present -> refuse cleanly.
      const pmPid = join(dataDir, "postmaster.pid");
      writeFileSync(pmPid, "12345\n");
      const blocked = capture(ws);
      expect(await run(["memory", "status", "--kernel", kernelDir], blocked.streams)).toEqual({ code: 1 });
      expect(blocked.stderr).toMatch(/currently open in a running harness daemon/i);
      rmSync(pmPid, { force: true });

      // Case 2: daemon live + no postmaster.pid -> warn on stderr, succeed, and release CLI lock.
      const warned = capture(ws);
      expect(await run(["memory", "status", "--kernel", kernelDir, "--json"], warned.streams)).toEqual({ code: 0 });
      expect(warned.stderr).toMatch(/local harness daemon is running/i);
      expect(JSON.parse(warned.stdout)).toMatchObject({ workspaceId: wsId, activeNotes: 0 });
      expect(existsSync(`${dataDir}.cli.lock`)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
