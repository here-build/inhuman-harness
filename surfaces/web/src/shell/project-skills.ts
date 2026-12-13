import type { ProjectRow, ScmResourceRow } from "@inhuman.tools/harness-contract";

import { useDial } from "../client/context.js";

export type SkillEntry = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly location: string;
  readonly invoke: string;
  readonly scope: "project" | "home";
};

type ScmSkillDial = {
  readonly scmResources?: { readonly list: readonly ScmResourceRow[] };
  readonly projectRows?: { readonly list: readonly ProjectRow[] };
  readonly project?: {
    readonly root: { readonly projectId?: string; readonly path?: string; readonly commands?: Record<string, unknown> };
  } | null;
  readonly projects?: ReadonlyMap<
    string,
    {
      readonly root: {
        readonly projectId?: string;
        readonly path?: string;
        readonly commands?: Record<string, unknown>;
      };
    }
  >;
  readonly kernel?: { readonly root: { readonly commands?: Record<string, unknown> } } | null;
};

/** Resolve canonical `projectId` for a workspace path from Electric `projects` or open ProjectDocuments. */
export function resolveProjectId(dial: ScmSkillDial, projectPath: string | null | undefined): string | null {
  const path = (projectPath ?? "").trim();
  if (path === "") return null;
  const match = dial.projectRows?.list.find((row) => row.workspacePath === path || row.projectId === path);
  if (match != null && match.projectId !== "") return match.projectId;
  if (dial.project?.root.path === path && (dial.project.root.projectId ?? "") !== "") {
    return dial.project.root.projectId!;
  }
  const held = dial.projects?.get(path)?.root.projectId;
  if (held != null && held !== "") return held;
  return null;
}

/**
 * Derive qualified skills reactively from the synced `scm_resources` Electric lane
 * (`kind === "skill"`). Matches daemon `qualifySkills` precedence: project first, then home.
 */
export function skillsFromScm(dial: ScmSkillDial, projectPath: string | null): SkillEntry[] {
  const rows = dial.scmResources?.list ?? [];
  const canonicalId = resolveProjectId(dial, projectPath);
  const path = (projectPath ?? "").trim();

  const projectSkills: Array<Omit<SkillEntry, "invoke">> = [];
  const homeSkills: Array<Omit<SkillEntry, "invoke">> = [];
  for (const row of rows) {
    if (row.kind !== "skill") continue;
    const parsed = parseSkillFrontmatter(row.source, row.name);
    if (row.scope === "project") {
      if (path === "") continue;
      if (row.scopeId === path || (canonicalId !== null && row.scopeId === canonicalId)) {
        projectSkills.push({
          name: parsed.name,
          description: parsed.description,
          body: parsed.body,
          location: `scm://project/${row.scopeId}/${parsed.name}`,
          scope: "project",
        });
      }
    } else if (row.scope === "kernel") {
      homeSkills.push({
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        location: `scm://home/${parsed.name}`,
        scope: "home",
      });
    }
  }

  const reserved = new Set<string>(Object.keys(dial.kernel?.root.commands ?? {}));
  const heldProject = path === "" ? null : dial.project?.root.path === path ? dial.project : dial.projects?.get(path);
  for (const cmd of Object.keys(heldProject?.root.commands ?? {})) reserved.add(cmd);

  const ordered = [...projectSkills, ...homeSkills];
  const seenName = new Set<string>();
  const used = new Set<string>();
  const qualified: SkillEntry[] = [];
  for (const entry of ordered) {
    const first = !seenName.has(entry.name);
    seenName.add(entry.name);
    const candidate =
      first && !reserved.has(entry.name) ? entry.name : first ? `skill:${entry.name}` : `${entry.scope}:${entry.name}`;
    let invoke = candidate;
    let suffix = 2;
    while (used.has(invoke)) {
      invoke = `${candidate}-${suffix}`;
      suffix += 1;
    }
    used.add(invoke);
    used.add(entry.name);
    qualified.push({ ...entry, invoke });
  }
  qualified.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return qualified;
}

/** Reactive skill catalog from Electric `scm_resources` lane when `/` slash completion is active. */
export function useProjectSkills(path: string, enabled: boolean): readonly SkillEntry[] {
  const dial = useDial();
  if (!enabled) return [];
  return skillsFromScm(dial, path);
}

function parseSkillFrontmatter(
  source: string,
  fallbackName: string,
): { readonly name: string; readonly description: string; readonly body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (match == null) return { name: fallbackName, description: "", body: source.replace(/\s+$/, "") };
  let name = fallbackName;
  let description = "";
  for (const line of match[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const raw = line.slice(colon + 1).trim();
    const unquoted =
      (raw.startsWith('"') && raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    if (key === "name" && unquoted !== "") name = unquoted;
    else if (key === "description") description = unquoted;
  }
  const body = source
    .slice(match[0].length)
    .replace(/^[\r\n]+/, "")
    .replace(/\s+$/, "");
  return { name, description, body };
}
