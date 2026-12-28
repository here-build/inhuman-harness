/**
 * Skill folders and bot markdown written from Settings.
 * Names cannot leave the root they were given.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";

import { asSystemPrompt } from "@inhuman.tools/harness-commons";
import type { ReasoningEffort } from "@inhuman.tools/plugin-sdk";
import { discoverProjectSkills, splitFrontmatter, type DiscoveredSkill } from "@inhuman.tools/project-instructions/skills";
import { stringify } from "yaml";

import { botDefinitionSchema, type BotMcpGrant } from "#harness/extensions/schemas/index.js";

import { rpcBadRequest } from "../../rpc/errors.js";
import { formatBotMarkdown } from "../bots/parse-bot-markdown.js";

/** Same gate as project-skills: tests do not touch the real home. */
export function skillsHome(): string | null {
  const override = process.env.INHUMAN_HOME?.trim();
  if (override !== undefined && override !== "") return override;
  if (process.env.VITEST) return null;
  return homedir();
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BOT_NAME = /^[\da-z][\w.-]*$/i;
const URI_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function assertLocalFsRoot(root: string, label: string): string {
  const trimmed = root.trim();
  if (trimmed === "" || URI_SCHEME.test(trimmed) || !isAbsolute(trimmed)) {
    throw rpcBadRequest(`${label}: expected an absolute local path, got ${JSON.stringify(root)}`);
  }
  return root;
}

export function validateSkillName(name: string): string {
  if (!SKILL_NAME.test(name) || name.length > 64) {
    throw rpcBadRequest("invalid skill name");
  }
  return name;
}

export function validateBotName(name: string): string {
  if (!BOT_NAME.test(name) || name.includes("..")) throw rpcBadRequest("invalid bot name");
  return name;
}

export type SkillFile = DiscoveredSkill & { readonly scope: "project" | "home" };

const HOME_DRAWERS = [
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

export function listSkillFiles(
  project: string | null,
  home: string | null,
  reserved?: ReadonlySet<string>,
): SkillFile[] {
  if (project != null) assertLocalFsRoot(project, "listSkillFiles(project)");
  if (home != null) assertLocalFsRoot(home, "listSkillFiles(home)");
  const start = project ?? home;
  if (start == null || start === "") return [];
  return discoverProjectSkills(start, home, reserved).map((row) => ({
    ...row,
    scope: underHome(row.location, home) ? "home" : "project",
  }));
}

function underHome(location: string, home: string | null): boolean {
  if (home == null || home === "") return false;
  return HOME_DRAWERS.some((drawer) => {
    const root = join(home, ...drawer.split("/"));
    return location.startsWith(root.endsWith(sep) ? root : root + sep);
  });
}

export function formatSkillMarkdown(name: string, description: string, body: string): string {
  validateSkillName(name);
  const head = stringify({ name, description }).trimEnd();
  return `---\n${head}\n---\n\n${body.replace(/\s+$/, "")}\n`;
}

export function writeSkillFile(root: string, name: string, description: string, body: string): string {
  const markdown = formatSkillMarkdown(name, description, body);
  const dir = containedDir(root, skillFolder(name));
  mkdirSync(dir, { recursive: true });
  const file = join(realpathSync(dir), "SKILL.md");
  writeFileSync(file, markdown);
  return file;
}

export function skillBodyFromSource(source: string): string {
  const split = splitFrontmatter(source);
  if (split.status === "missing" || split.status === "unterminated") {
    return split.body.replace(/\s+$/, "");
  }
  return split.body.replace(/^[\r\n]+/, "").replace(/\s+$/, "");
}

/** Markdown under the frontmatter. The list row does not carry this. */
export function skillBody(location: string): string {
  assertLocalFsRoot(location, "skillBody");
  return skillBodyFromSource(readFileSync(location, "utf8"));
}

export function removeSkillFile(root: string, name: string): void {
  assertLocalFsRoot(root, "removeSkillFile");
  validateSkillName(name);
  mkdirSync(root, { recursive: true });
  const base = realpathSync(root);
  const dir = join(base, ".agents", "skills", name);
  if (!existsSync(dir)) return;
  const placed = realpathSync(dir);
  if (placed !== base && !placed.startsWith(base.endsWith(sep) ? base : base + sep)) {
    throw rpcBadRequest("path escaped its root");
  }
  rmSync(placed, { recursive: true, force: true });
}

export type BotAuthoring = {
  readonly invokes: readonly string[];
  readonly reasoningEffort: ReasoningEffort | null;
  readonly modelPreferences: readonly string[];
  readonly behavior: Readonly<Record<string, unknown>> | null;
  readonly mcp: readonly BotMcpGrant[];
};

export function readBotAuthoringFromSource(name: string, source: string): BotAuthoring | null {
  let stem: string;
  try {
    stem = validateBotName(name);
  } catch {
    return null;
  }
  const split = splitFrontmatter(source);
  if (split.status !== "ok") return null;
  const bag = split.head;
  const named = bag.name;
  if (typeof named === "string" && named.trim() !== "" && named.trim() !== stem) return null;
  const admitted = botDefinitionSchema.safeParse({
    ...bag,
    name: stem,
    instructions: split.body,
  });
  if (!admitted.success) return null;
  const behavior = admitted.data.behavior;
  return {
    invokes: admitted.data.invokes,
    reasoningEffort: admitted.data.reasoningEffort ?? null,
    modelPreferences: admitted.data.modelPreferences,
    behavior: behavior == null ? null : recordOf(behavior),
    mcp: admitted.data.mcp,
  };
}

/** Admitted fields a later save must keep when the caller omits them. Null when the file is missing or will not admit. */
export function readBotAuthoring(dir: string, name: string): BotAuthoring | null {
  assertLocalFsRoot(dir, "readBotAuthoring");
  let stem: string;
  try {
    stem = validateBotName(name);
  } catch {
    return null;
  }
  const file = join(dir, `${stem}.md`);
  if (!existsSync(file)) return null;
  return readBotAuthoringFromSource(stem, readFileSync(file, "utf8"));
}

export type BotAuthoringInput = {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly recipeScope: "session" | "project" | "global";
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly keepAlive: boolean;
  readonly invokes?: readonly string[];
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly modelPreferences?: readonly string[];
  readonly behavior?: Readonly<Record<string, unknown>> | null;
  readonly mcp?: readonly BotMcpGrant[] | null;
};

export function formatBotAuthoringMarkdown(bot: BotAuthoringInput): string {
  validateBotName(bot.name);
  const recipeScope = bot.recipeScope === "project" ? "workspace" : bot.recipeScope;
  return formatBotMarkdown({
    name: bot.name,
    recipeScope,
    instructions: asSystemPrompt(bot.instructions),
    description: bot.description,
    tools: bot.tools,
    skills: bot.skills,
    keepAlive: bot.keepAlive,
    ...(bot.invokes == null ? {} : { invokes: bot.invokes }),
    ...(bot.reasoningEffort == null ? {} : { reasoningEffort: bot.reasoningEffort }),
    ...(bot.modelPreferences == null ? {} : { modelPreferences: bot.modelPreferences }),
    ...(bot.behavior == null ? {} : { behavior: bot.behavior }),
    ...(bot.mcp == null || bot.mcp.length === 0 ? {} : { mcp: bot.mcp }),
  });
}

export function writeBotFile(dir: string, bot: BotAuthoringInput): string {
  const markdown = formatBotAuthoringMarkdown(bot);
  const file = join(containedDir(dir, "."), `${validateBotName(bot.name)}.md`);
  writeFileSync(file, markdown);
  return file;
}

export function removeBotFile(dir: string, name: string): void {
  rmSync(join(containedDir(dir, "."), `${validateBotName(name)}.md`), { force: true });
}

function recordOf(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value));
}

function skillFolder(name: string): string {
  return join(".agents", "skills", validateSkillName(name));
}

/** `rel` stays inside `root` after the directory is created. */
function containedDir(root: string, rel: string): string {
  assertLocalFsRoot(root, "containedDir");
  mkdirSync(root, { recursive: true });
  const base = realpathSync(root);
  const dir = join(base, rel);
  mkdirSync(dir, { recursive: true });
  const placed = realpathSync(dir);
  if (placed !== base && !placed.startsWith(base.endsWith(sep) ? base : base + sep)) {
    throw rpcBadRequest("path escaped its root");
  }
  return placed;
}
