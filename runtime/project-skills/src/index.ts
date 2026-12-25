/**
 * Gentlemen's drawers first, then courtesy vendor dirs. Project walks
 * cwd to git root. One level. Farm symlink is not the Claude drawer.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { gitDirOf } from "@inhuman.tools/project-instructions";

import { splitFrontmatter } from "./frontmatter.js";

export { splitFrontmatter, type FrontmatterSplit } from "./frontmatter.js";
export {
  runCompiledSkill,
  resumeCompiledSkill,
  type CompiledSkillProgram,
  type CompiledSkillRunOptions,
  type CompiledSkillRunResult,
} from "./compiled-skill.js";

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DESCRIPTION_MAX = 1024;
const PROJECT_DRAWERS = [
  ".inhuman/skills",
  ".agents/skills",
  ".claude/skills",
  ".cursor/skills",
  ".codex/skills",
  ".github/skills",
  ".gemini/skills",
  ".grok/skills",
  ".opencode/skills",
  ".pi/skills",
] as const;
const USER_DRAWERS = [
  ".agents/skills",
  ".config/agents/skills",
  ".claude/skills",
  ".cursor/skills",
  ".codex/skills",
  ".copilot/skills",
  ".gemini/skills",
  ".grok/skills",
  ".config/opencode/skills",
  ".pi/agent/skills",
] as const;

export type DiscoveredSkill = {
  readonly name: string;
  readonly description: string;
  readonly location: string;
  readonly invoke: string;
};

export function discoverProjectSkills(
  projectPath: string,
  home?: string | null,
  reserved: ReadonlySet<string> = new Set(),
): DiscoveredSkill[] {
  if (projectPath === "") return [];
  const seen = new Set<string>();
  const texts = new Map<string, Set<string>>();
  const project: DiscoveredSkill[] = [];
  for (const dir of walkToRepoRoot(projectPath)) {
    for (const drawer of PROJECT_DRAWERS) {
      scanDrawer(join(dir, ...drawer.split("/")), dir, project, seen, texts);
    }
  }
  const user: DiscoveredSkill[] = [];
  const inhumanHome = process.env.INHUMAN_HOME?.trim();
  if (home === undefined) {
    if (inhumanHome) {
      scanDrawer(join(inhumanHome, "skills"), inhumanHome, user, seen, texts);
      for (const drawer of USER_DRAWERS) {
        scanDrawer(join(inhumanHome, ...drawer.split("/")), inhumanHome, user, seen, texts);
      }
    } else {
      const userHome = homedir();
      scanDrawer(join(userHome, ".inhuman", "skills"), userHome, user, seen, texts);
      for (const drawer of USER_DRAWERS) {
        scanDrawer(join(userHome, ...drawer.split("/")), userHome, user, seen, texts);
      }
    }
  } else if (home != null && home !== "") {
    scanDrawer(join(home, "skills"), home, user, seen, texts);
    scanDrawer(join(home, ".inhuman", "skills"), home, user, seen, texts);
    for (const drawer of USER_DRAWERS) {
      scanDrawer(join(home, ...drawer.split("/")), home, user, seen, texts);
    }
  }
  return qualify([...project, ...user], reserved);
}

export type SkillExpansion = {
  /** What was typed. Unchanged when the slash is not a skill. */
  readonly prompt: string;
  /** Model injection when it differs from `prompt`. Null otherwise. */
  readonly derived: string | null;
};

export function expandSkillPrompt(
  text: string,
  skills: readonly { readonly name: string; readonly location: string; readonly invoke?: string }[],
  reserved: ReadonlySet<string>,
  readSource?: (location: string) => string | null,
): SkillExpansion {
  const trimmed = text.trim();
  const hit = skillSlash(trimmed, skills, reserved);
  if (hit == null) return { prompt: trimmed, derived: null };
  let source: string | null = null;
  if (readSource !== undefined) {
    source = readSource(hit.skill.location);
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(hit.skill.location)) {
    try {
      source = readFileSync(hit.skill.location, "utf8");
    } catch {
      source = null;
    }
  }
  if (source == null) return { prompt: trimmed, derived: null };
  const parsed = parseSkillMarkdown(source, hit.skill.name);
  if (parsed == null) return { prompt: trimmed, derived: null };
  const body = parsed.body.trim();
  if (body === "") return { prompt: trimmed, derived: null };
  const injection = skillInjection(hit.skill.name, hit.skill.location, body, hit.rest);
  if (injection === trimmed) return { prompt: trimmed, derived: null };
  return { prompt: trimmed, derived: injection };
}

function skillInjection(name: string, location: string, body: string, rest: string): string {
  const block = `<skill name="${name}" location="${location}">\n${body}\n</skill>`;
  return rest === "" ? block : `${block}\n\n${rest}`;
}

function walkToRepoRoot(start: string): string[] {
  const out: string[] = [];
  let dir = resolve(start);
  for (;;) {
    out.push(dir);
    if (gitDirOf(dir) != null) return out;
    const parent = dirname(dir);
    if (parent === dir) return [resolve(start)];
    dir = parent;
  }
}

function scanDrawer(
  root: string,
  origin: string,
  out: DiscoveredSkill[],
  seen: Set<string>,
  texts: Map<string, Set<string>>,
): void {
  if (pointsAtClaude(root, origin) || pointsAtClaude(dirname(root), origin)) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (!NAME.test(name) || name.length > 64) continue;
    const location = join(root, name, "SKILL.md");
    let real;
    try {
      real = realpathSync(location);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    const parsed = parseSkillFile(location, name);
    if (parsed == null) continue;
    const bag = texts.get(name) ?? new Set<string>();
    if (bag.has(parsed.text)) continue;
    seen.add(real);
    bag.add(parsed.text);
    texts.set(name, bag);
    out.push({ name: parsed.name, description: parsed.description, location, invoke: parsed.name });
  }
}

export function qualifySkills(rows: DiscoveredSkill[], reserved: ReadonlySet<string> = new Set()): DiscoveredSkill[] {
  return qualify(rows, reserved);
}

function qualify(rows: DiscoveredSkill[], reserved: ReadonlySet<string>): DiscoveredSkill[] {
  const used = new Set<string>();
  const seenName = new Set<string>();
  const out: DiscoveredSkill[] = [];
  for (const row of rows) {
    const first = !seenName.has(row.name);
    seenName.add(row.name);
    const invoke =
      first && !reserved.has(row.name)
        ? row.name
        : first
          ? uniqueInvoke(`skill:${row.name}`, used)
          : uniqueInvoke(qualifyInvoke(row), used);
    used.add(invoke);
    used.add(row.name);
    out.push({ ...row, invoke });
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

function qualifyInvoke(row: DiscoveredSkill): string {
  const location = row.location.replaceAll("\\", "/");
  if (location.startsWith("plugin://")) {
    const rest = location.slice("plugin://".length);
    const slash = rest.indexOf("/");
    const rawPlugin = slash === -1 ? rest : rest.slice(0, slash);
    let pluginName = rawPlugin;
    try {
      pluginName = decodeURIComponent(rawPlugin);
    } catch {
      /* keep raw prefix if encoding is malformed */
    }
    return `${pluginName || "plugin"}:${row.name}`;
  }
  if (location.includes("/.config/agents/skills/")) return `config:${row.name}`;
  if (location.includes("/.config/opencode/skills/")) return `opencode:${row.name}`;
  if (location.includes("/.pi/agent/skills/")) return `pi:${row.name}`;
  if (location.includes("/.claude/skills/")) return `claude:${row.name}`;
  if (location.includes("/.agents/skills/")) return `agents:${row.name}`;
  if (location.includes("/.cursor/skills/")) return `cursor:${row.name}`;
  if (location.includes("/.codex/skills/")) return `codex:${row.name}`;
  if (location.includes("/.github/skills/")) return `github:${row.name}`;
  if (location.includes("/.copilot/skills/")) return `copilot:${row.name}`;
  if (location.includes("/.gemini/skills/")) return `gemini:${row.name}`;
  if (location.includes("/.grok/skills/")) return `grok:${row.name}`;
  if (location.includes("/.opencode/skills/")) return `opencode:${row.name}`;
  if (location.includes("/.pi/skills/")) return `pi:${row.name}`;
  return row.name;
}

function uniqueInvoke(base: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  let i = 2;
  for (;;) {
    const next = `${base}-${i}`;
    if (!used.has(next)) return next;
    i += 1;
  }
}

function skillSlash(
  text: string,
  skills: readonly { readonly name: string; readonly location: string; readonly invoke?: string }[],
  reserved: ReadonlySet<string>,
): { skill: { name: string; location: string }; rest: string } | null {
  const first = (text.split("\n")[0] ?? "").trim();
  const token = first.split(/\s/)[0] ?? "";
  if (!token.startsWith("/") || token.length < 2) return null;
  if (token.includes("/", 1) || token.includes("\\")) return null;
  const verb = token.slice(1);
  if (reserved.has(verb)) return null;
  const prefixed = verb.startsWith("skill:") ? verb.slice("skill:".length) : null;
  if (prefixed != null && !NAME.test(prefixed)) return null;
  const skill =
    prefixed != null
      ? skills.find((row) => row.name === prefixed)
      : (skills.find((row) => (row.invoke ?? row.name) === verb) ??
        skills.find((row) => row.name === verb && !reserved.has(row.name)));
  if (skill == null) return null;
  const rest = text.slice(text.indexOf(verb) + verb.length).trim();
  return { skill, rest };
}

function pointsAtClaude(path: string, projectPath: string): boolean {
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
    const target = realpathSync(path);
    const claude = join(projectPath, ".claude");
    const claudeReal = existsSync(claude) ? realpathSync(claude) : resolve(claude);
    return target === claudeReal || target.startsWith(claudeReal + sep);
  } catch {
    return false;
  }
}

type CachedSkillFile = {
  readonly mtimeMs: number;
  readonly size: number;
  readonly dirName: string;
  readonly parsed: { name: string; description: string; text: string } | null;
};
const skillFileCache = new Map<string, CachedSkillFile>();

function parseSkillFile(location: string, dirName: string): { name: string; description: string; text: string } | null {
  let st: { readonly mtimeMs: number; readonly size: number };
  try {
    st = statSync(location);
  } catch {
    skillFileCache.delete(location);
    return null;
  }
  const cached = skillFileCache.get(location);
  if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.dirName === dirName) {
    return cached.parsed;
  }
  let source;
  try {
    source = readFileSync(location, "utf8");
  } catch {
    skillFileCache.delete(location);
    return null;
  }
  const parsed = parseSkillMarkdown(source, dirName);
  const result = parsed == null ? null : { name: parsed.name, description: parsed.description, text: parsed.text };
  skillFileCache.set(location, { mtimeMs: st.mtimeMs, size: st.size, dirName, parsed: result });
  return result;
}

export function parseSkillMarkdown(
  source: string,
  dirName: string,
): { name: string; description: string; body: string; text: string } | null {
  const text = source.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const split = splitFrontmatter(text);
  if (split.status !== "ok") return null;
  const bag = split.head;
  const parsedName = typeof bag.name === "string" ? bag.name : "";
  const name = parsedName === "" ? dirName : parsedName;
  const description = typeof bag.description === "string" ? bag.description : "";
  if (name !== dirName || !NAME.test(name) || name.length > 64) return null;
  if (description === "" || description.length > DESCRIPTION_MAX) return null;
  return { name, description, body: split.body, text };
}
