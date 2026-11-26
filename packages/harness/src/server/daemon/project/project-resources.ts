import { existsSync, realpathSync, statSync } from "node:fs";

import { invariant } from "@inhuman.tools/error-with-invariant";
import type { ProjectKind, ScmResourceKind, ScmResourceRow } from "@inhuman.tools/harness-contract/schema";

import { BotsWatcher, projectBotsDir, readBotDirSources, type BotMarkdownSource } from "../bots/index.js";

export type ProjectResourceRef = {
  readonly projectId: string;
  readonly workspacePath: string;
  readonly kind: ProjectKind;
};

export type ProjectBehaviorSource = {
  readonly name: string;
  readonly source: string;
};

/** Contour abstraction for project workspace path validation and bot/behavior resources (#24). */
export interface ProjectResourcesPort {
  normalizeWorkspacePath(workspacePath: string, kind: ProjectKind): string;
  listBotSources(project: ProjectResourceRef): BotMarkdownSource[];
  watchBots(project: ProjectResourceRef, onChange: () => void): Disposable | null;
  listBehaviorSources(project: ProjectResourceRef): readonly ProjectBehaviorSource[];
}

/** Local contour implementation backed by the project workspace directory under `kind === "local"`. */
export class LocalProjectResources implements ProjectResourcesPort {
  normalizeWorkspacePath(workspacePath: string, kind: ProjectKind): string {
    if (kind !== "local") return workspacePath;
    const resolved = realpathSync(workspacePath);
    invariant(statSync(resolved).isDirectory(), `ProjectDaemon: not a directory: ${workspacePath}`);
    return resolved;
  }

  listBotSources(project: ProjectResourceRef): BotMarkdownSource[] {
    if (project.kind !== "local" || !existsSync(project.workspacePath)) return [];
    return readBotDirSources(projectBotsDir(project.workspacePath));
  }

  watchBots(project: ProjectResourceRef, onChange: () => void): Disposable | null {
    if (project.kind !== "local" || !existsSync(project.workspacePath)) return null;
    return new BotsWatcher(projectBotsDir(project.workspacePath), onChange);
  }

  listBehaviorSources(): readonly ProjectBehaviorSource[] {
    return [];
  }
}

/** Server contour implementation backed by `scm_resources` in the kernel Agent DB with zero local FS I/O. */
export class DbProjectResources implements ProjectResourcesPort {
  constructor(
    private readonly listScmRows: (
      scope: "kernel" | "project",
      scopeId: string,
      kind: ScmResourceKind,
    ) => ScmResourceRow[],
  ) {}

  normalizeWorkspacePath(workspacePath: string): string {
    return workspacePath;
  }

  listBotSources(project: ProjectResourceRef): BotMarkdownSource[] {
    return this.#collect(project, "bot").map((row) => ({
      stem: row.name,
      label: `server://bot/project/${row.name}`,
      source: row.source,
    }));
  }

  watchBots(): Disposable | null {
    return null;
  }

  listBehaviorSources(project: ProjectResourceRef): readonly ProjectBehaviorSource[] {
    return this.#collect(project, "behavior").map((row) => ({
      name: row.name,
      source: row.source,
    }));
  }

  #collect(project: ProjectResourceRef, kind: ScmResourceKind): ScmResourceRow[] {
    const byName = new Map<string, ScmResourceRow>();
    // Prefer canonical `projectId`, falling back to `workspacePath` for legacy keyed rows.
    if (project.workspacePath !== "" && project.workspacePath !== project.projectId) {
      for (const row of this.listScmRows("project", project.workspacePath, kind)) {
        byName.set(row.name, row);
      }
    }
    if (project.projectId !== "") {
      for (const row of this.listScmRows("project", project.projectId, kind)) {
        byName.set(row.name, row);
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
}
