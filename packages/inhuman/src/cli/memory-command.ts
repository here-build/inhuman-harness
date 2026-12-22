/**
 * `inhuman memory status | list | show | search | forget`: inspect and curate
 * canonical project memory stored in the universal SQLite store (`~/.harness/memory/<prefix>/<id>/memory.db`).
 */
import { resolve } from "node:path";

import { Command, Option } from "clipanion";

import { KernelCommand } from "./context.js";

async function loadMemoryRuntime() {
  return await import("@inhuman.tools/harness/server");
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
      const { memoryWorkspaceId, memoryDbPath, SqliteUniversalStore } = await loadMemoryRuntime();
      const wsId = memoryWorkspaceId(wsPath);
      const dbFile = memoryDbPath(wsPath);
      const store = new SqliteUniversalStore(wsPath);
      try {
        await store.bootstrap();
        const status = await store.status();
        const payload = { workspace: wsPath, workspaceId: wsId, dbPath: dbFile, ...status };
        if (this.json) {
          this.context.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          this.context.stdout.write(
            `${[
              `Workspace:          ${wsPath}`,
              `Workspace ID:       ${wsId}`,
              `Database:           ${dbFile}`,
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
        await store.close();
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
      const { SqliteUniversalStore } = await loadMemoryRuntime();
      const store = new SqliteUniversalStore(wsPath);
      try {
        await store.bootstrap();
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
        await store.close();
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
      const { SqliteUniversalStore } = await loadMemoryRuntime();
      const store = new SqliteUniversalStore(wsPath);
      try {
        await store.bootstrap();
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
        await store.close();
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
      const { createGitFreshnessProbe, SqliteUniversalStore } = await loadMemoryRuntime();
      const store = new SqliteUniversalStore(wsPath);
      try {
        await store.bootstrap();
        const pack = await store.find({
          query: this.query,
          limit: parsedLimit,
          freshnessProbe: createGitFreshnessProbe(wsPath),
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
        await store.close();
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
      const { SqliteUniversalStore } = await loadMemoryRuntime();
      const store = new SqliteUniversalStore(wsPath);
      try {
        await store.bootstrap();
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
        await store.close();
      }
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}
