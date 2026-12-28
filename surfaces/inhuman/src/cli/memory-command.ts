/**
 * `inhuman memory status | list | show | search | forget`: inspect and curate
 * canonical project memory stored in the universal PostgreSQL/PGlite store (`~/.harness/memory/<prefix>/<id>/pgdata`).
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";

import { daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import { Command, Option } from "clipanion";

import { KernelCommand } from "./context.js";

const MEMORY_CLI_LOCK_TIMEOUT_MS = 5_000;
const MEMORY_CLI_LOCK_STALE_EMPTY_MS = 2_000;
const DAEMON_PROBE_TIMEOUT_MS = 300;

async function isDaemonSocketAlive(kernelPath: string): Promise<boolean> {
  const socketPath = daemonSocketPath(kernelPath);
  if (!existsSync(socketPath)) return false;
  return await new Promise<boolean>((_resolve) => {
    const socket = connect(socketPath);
    const settle = (alive: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      _resolve(alive);
    };
    const timer = setTimeout(() => settle(false), DAEMON_PROBE_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      settle(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      settle(false);
    });
  });
}

async function loadMemoryRuntime() {
  return await import("@inhuman.tools/harness/server");
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readLockPid(lockPath: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8").trim();
  } catch {
    return null;
  }
  if (raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as { readonly pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
  } catch {
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }
}

async function acquireMemoryCliLock(dataDir: string): Promise<() => void> {
  const parent = dirname(dataDir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const lockPath = `${dataDir}.cli.lock`;
  const deadline = Date.now() + MEMORY_CLI_LOCK_TIMEOUT_MS;

  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      let lockIno: number | undefined;
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAtMs: Date.now() }));
        lockIno = fstatSync(fd).ino;
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (lockIno !== undefined && lstatSync(lockPath).ino !== lockIno) return;
          unlinkSync(lockPath);
        } catch {
          /* already removed */
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }

    const holderPid = readLockPid(lockPath);
    let stale = false;
    if (holderPid !== null) {
      stale = !pidAlive(holderPid);
    } else {
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs >= MEMORY_CLI_LOCK_STALE_EMPTY_MS;
      } catch {
        continue;
      }
    }
    if (stale) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* already removed */
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Memory store at ${dataDir} is locked by another CLI process (PID ${holderPid ?? "unknown"}).`);
    }
    await new Promise((_resolve) => setTimeout(_resolve, 50));
  }
}

async function openWorkspaceMemoryStore(
  wsPath: string,
  options: { readonly kernelPath: string; readonly stderr: NodeJS.WriteStream },
) {
  const runtime = await loadMemoryRuntime();
  const wsId = runtime.memoryWorkspaceId(wsPath);
  const dataDir = runtime.memoryDataDir(wsPath);
  const daemonLive = await isDaemonSocketAlive(options.kernelPath);
  if (daemonLive) {
    const postmasterPidPath = join(dataDir, "postmaster.pid");
    if (existsSync(postmasterPidPath)) {
      throw new Error(
        `Memory database at ${dataDir} is currently open in a running harness daemon (${options.kernelPath}). ` +
          `Stop the daemon first (\`inhuman stop\`) to avoid concurrent PGlite access.`,
      );
    }
    options.stderr.write(
      `Warning: local harness daemon is running at ${options.kernelPath}; opening workspace memory directly (avoid concurrent memory operations).\n`,
    );
  }
  const releaseLock = await acquireMemoryCliLock(dataDir);
  try {
    const driver = runtime.openPgliteDriver(dataDir);
    const store = new runtime.PostgresUniversalStore(driver, {
      workspaceId: wsId,
      closeExecutorOnClose: true,
    });
    await store.bootstrap();
    const close = async (): Promise<void> => {
      try {
        await store.close();
      } finally {
        releaseLock();
      }
    };
    return { runtime, wsId, dataDir, store, close };
  } catch (error) {
    releaseLock();
    throw error;
  }
}

abstract class WorkspaceMemoryCommand extends KernelCommand {
  workspace = Option.String("--workspace,-w", {
    description: "workspace directory (defaults to current working directory)",
    required: false,
  });
  json = Option.Boolean("--json", false, {
    description: "print machine-readable JSON output",
  });

  protected workspacePath(): string {
    return resolve(this.workspace ?? this.context.cwd);
  }

  protected openStore(wsPath: string) {
    return openWorkspaceMemoryStore(wsPath, {
      kernelPath: this.kernelPath(),
      stderr: this.context.stderr,
    });
  }
}

export class MemoryCommand extends KernelCommand {
  static paths = [["memory"]];
  static usage = Command.Usage({
    category: "Memory",
    description: "inspect and curate canonical project memory notes",
  });

  async execute(): Promise<number> {
    this.context.stderr.write("Specify a memory command: status, list, show, search, forget\n");
    return 2;
  }
}

export class MemoryStatusCommand extends WorkspaceMemoryCommand {
  static paths = [["memory", "status"]];
  static usage = Command.Usage({
    category: "Memory",
    description: "show active notes, episodes, and embedding index status for a workspace",
  });

  async execute(): Promise<number> {
    const wsPath = this.workspacePath();
    try {
      const { wsId, dataDir, store, close } = await this.openStore(wsPath);
      try {
        const status = await store.status();
        const payload = { workspace: wsPath, workspaceId: wsId, dbPath: dataDir, ...status };
        if (this.json) {
          this.context.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          this.context.stdout.write(
            `${[
              `Workspace:          ${wsPath}`,
              `Workspace ID:       ${wsId}`,
              `Database:           ${dataDir}`,
              `Active notes:       ${status.activeNotes}`,
              `Superseded notes:   ${status.supersededNotes}`,
              `Episodes:           ${status.episodes}`,
              `Embedded notes:     ${status.embeddedNotes}`,
              `Pending embeddings: ${status.pendingEmbeddings}`,
              `Snapshot revision:  ${status.snapshotRevision}`,
            ].join("\n")}\n`,
          );
        }
        return 0;
      } finally {
        await close();
      }
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}

export class MemoryListCommand extends WorkspaceMemoryCommand {
  static paths = [["memory", "list"]];
  static usage = Command.Usage({
    category: "Memory",
    description: "list active canonical memory notes (table of contents)",
  });

  limit = Option.String("--limit,-n", {
    description: "maximum number of notes to list (default: 100)",
    required: false,
  });

  async execute(): Promise<number> {
    const wsPath = this.workspacePath();
    const parsedLimit = this.limit === undefined ? 100 : Number.parseInt(this.limit, 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      this.context.writeErr("--limit must be a positive integer");
      return 2;
    }
    try {
      const { store, close } = await this.openStore(wsPath);
      try {
        const toc = await store.toc({ limit: parsedLimit });
        if (this.json) {
          this.context.stdout.write(`${JSON.stringify(toc, null, 2)}\n`);
          return 0;
        }
        if (toc.entries.length === 0) {
          this.context.stdout.write("No active memory notes.\n");
          return 0;
        }
        for (const entry of toc.entries) {
          const anchors = entry.anchorPaths.length > 0 ? ` [${entry.anchorPaths.join(", ")}]` : "";
          this.context.stdout.write(
            `${entry.id}  (${entry.kind}/${entry.priority}, rev ${entry.revision})  ${entry.summary}${anchors}\n`,
          );
        }
        return 0;
      } finally {
        await close();
      }
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}

export class MemoryShowCommand extends WorkspaceMemoryCommand {
  static paths = [["memory", "show"]];
  static usage = Command.Usage({
    category: "Memory",
    description: "display a memory note or episode by id",
  });

  id = Option.String({ name: "id" });

  async execute(): Promise<number> {
    const wsPath = this.workspacePath();
    const targetId = this.id.trim();
    if (targetId === "") {
      this.context.writeErr("note or episode id is required");
      return 2;
    }
    try {
      const { store, close } = await this.openStore(wsPath);
      try {
        const note = await store.readNote(targetId);
        if (note !== null) {
          if (this.json) {
            this.context.stdout.write(`${JSON.stringify({ type: "note", note }, null, 2)}\n`);
          } else {
            this.context.stdout.write(
              `${[
                `ID:        ${note.id}`,
                `Slug:      ${note.slug}`,
                `Kind:      ${note.kind} (${note.priority})`,
                `Revision:  ${note.revision}`,
                `Status:    ${note.invalidAt === null ? "active" : `superseded/invalidated at ${note.invalidAt}`}`,
                `Summary:   ${note.summary}`,
                note.anchors.length > 0
                  ? `Anchors:   ${note.anchors.map((a) => `${a.path}${a.symbol ? `#${a.symbol}` : ""}`).join(", ")}`
                  : "",
                "",
                note.body,
              ]
                .filter((line, idx) => idx >= 7 || line !== "")
                .join("\n")}\n`,
            );
          }
          return 0;
        }
        const episode = await store.readEpisode(targetId);
        if (episode !== null) {
          if (this.json) {
            this.context.stdout.write(`${JSON.stringify({ type: "episode", episode }, null, 2)}\n`);
          } else {
            this.context.stdout.write(
              `${[
                `Episode:   ${episode.id}`,
                `Request:   ${episode.requestId}`,
                `Created:   ${new Date(episode.createdAt).toISOString()}`,
                `Slices:    ${episode.slices.length}`,
                "",
                ...episode.slices.map((s, idx) => `--- Slice ${idx + 1} (${s.ref.field}) ---\n${s.text}`),
              ].join("\n")}\n`,
            );
          }
          return 0;
        }
        this.context.writeErr(`memory record not found: ${targetId}`);
        return 1;
      } finally {
        await close();
      }
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}

export class MemorySearchCommand extends WorkspaceMemoryCommand {
  static paths = [["memory", "search"]];
  static usage = Command.Usage({
    category: "Memory",
    description: "search canonical memory notes with live Git anchor freshness verification",
  });

  limit = Option.String("--limit,-n", {
    description: "maximum results (default: 10)",
    required: false,
  });
  query = Option.String({ name: "query" });

  async execute(): Promise<number> {
    const wsPath = this.workspacePath();
    const parsedLimit = this.limit === undefined ? 10 : Number.parseInt(this.limit, 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      this.context.writeErr("--limit must be a positive integer");
      return 2;
    }
    try {
      const { runtime, store, close } = await this.openStore(wsPath);
      try {
        const pack = await store.find({
          query: this.query,
          limit: parsedLimit,
          freshnessProbe: runtime.createGitFreshnessProbe(wsPath),
        });
        if (this.json) {
          this.context.stdout.write(`${JSON.stringify(pack, null, 2)}\n`);
          return 0;
        }
        if (pack.items.length === 0) {
          this.context.stdout.write("No matching memory notes.\n");
          return 0;
        }
        for (const item of pack.items) {
          const drift =
            item.freshness === "drifted" || item.freshness === "missing_anchor"
              ? ` [${item.freshness}: ${item.driftedPaths.join(", ")}]`
              : item.freshness === "verified"
                ? " [verified]"
                : "";
          this.context.stdout.write(
            `${item.noteId}  (${item.kind}/${item.priority})${drift}  ${item.summary}\n  ${item.snippet}\n`,
          );
        }
        return 0;
      } finally {
        await close();
      }
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}

export class MemoryForgetCommand extends WorkspaceMemoryCommand {
  static paths = [["memory", "forget"]];
  static usage = Command.Usage({
    category: "Memory",
    description: "invalidate (forget) an active memory note by id",
  });

  id = Option.String({ name: "id" });

  async execute(): Promise<number> {
    const wsPath = this.workspacePath();
    const targetId = this.id.trim();
    if (targetId === "") {
      this.context.writeErr("note id is required");
      return 2;
    }
    try {
      const { store, close } = await this.openStore(wsPath);
      try {
        const forgotten = await store.forgetNote(targetId);
        if (this.json) {
          this.context.stdout.write(`${JSON.stringify({ id: targetId, forgotten }, null, 2)}\n`);
          return forgotten ? 0 : 1;
        }
        if (!forgotten) {
          this.context.writeErr(`active memory note not found: ${targetId}`);
          return 1;
        }
        this.context.stdout.write(`Forgot memory note ${targetId}\n`);
        return 0;
      } finally {
        await close();
      }
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}
