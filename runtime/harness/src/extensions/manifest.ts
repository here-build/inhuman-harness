import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";

import { parseSkillMarkdown, splitFrontmatter } from "@inhuman.tools/project-instructions/skills";
import type { z } from "zod";

import { activePluginArtifactCache } from "./cache.js";
import { jailedInside } from "./jail.js";
import { behaviorSelectionSchema } from "./schemas/bot-definition.js";
import { pluginManifestSchema } from "./schemas/plugin-manifest.js";
import { PluginSurfaceError } from "./surface-error.js";

const WARM_TEXT_EXTS = new Set([".json", ".scm", ".prompt", ".md", ".hbs", ".yaml", ".yml", ".txt"]);

export function pluginDiskReadCount(): number {
  return activePluginArtifactCache().diskReadCount;
}

export function resetPluginDiskReadCount(): void {
  activePluginArtifactCache().resetDiskReadCount();
}

export function markImmutablePluginRoot(root: string): void {
  const cache = activePluginArtifactCache();
  const resolved = resolve(root);
  cache.immutableRoots.add(resolved);
  cache.warmedPaths.add(resolved);
  try {
    const real = realpathSync(resolved);
    cache.immutableRoots.add(real);
    cache.warmedPaths.add(real);
  } catch {
    /* non-existent path stays registered under its resolved form */
  }
}

export function isImmutablePluginRoot(pathOrRoot: string): boolean {
  const cache = activePluginArtifactCache();
  const resolved = resolve(pathOrRoot);
  for (const root of cache.immutableRoots) {
    if (resolved === root || resolved.startsWith(`${root}${sep}`)) return true;
  }
  return false;
}

export function hasCachedPluginText(filePath: string): boolean {
  return activePluginArtifactCache().fileTextCache.has(resolve(filePath));
}

export function readPluginText(filePath: string, immutable?: boolean): string {
  const cache = activePluginArtifactCache();
  const resolved = resolve(filePath);
  const useCache = immutable === true || isImmutablePluginRoot(resolved);
  if (useCache) {
    const cached = cache.fileTextCache.get(resolved);
    if (cached !== undefined) return cached;
  }
  cache.diskReadCount += 1;
  const text = readFileSync(resolved, "utf8");
  if (useCache) {
    cache.fileTextCache.set(resolved, text);
    cache.warmedPaths.add(resolved);
    try {
      const real = realpathSync(resolved);
      if (real !== resolved) {
        cache.fileTextCache.set(real, text);
        cache.warmedPaths.add(real);
      }
    } catch {
      /* ignore realpath miss */
    }
  }
  return text;
}

function walkWarmDir(dir: string): void {
  const cache = activePluginArtifactCache();
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const child = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      cache.warmedPaths.add(child);
      walkWarmDir(child);
    } else if (entry.isFile()) {
      cache.warmedPaths.add(child);
      if (WARM_TEXT_EXTS.has(extname(entry.name).toLowerCase())) {
        readPluginText(child, true);
      }
    }
  }
}

/** Preload an immutable bundled plugin directory into memory so runtime boot reads zero files from disk. */
export function warmPluginDirectory(root: string): ResolvedSurface {
  const resolved = resolve(root);
  markImmutablePluginRoot(resolved);
  if (existsSync(resolved)) {
    walkWarmDir(resolved);
  }
  return resolvePackageSurface(resolved, { immutable: true });
}

export type BehaviorSelection = z.infer<typeof behaviorSelectionSchema>;

export type ResolvedBehavior = BehaviorSelection & {
  readonly programPath: string;
  readonly programSource: string;
  readonly environmentPath: string;
};

export type BotScope = "session" | "project" | "global";

export type ResolvedBot = {
  readonly path: string;
  /** File stem. */
  readonly name: string;
  /** Frontmatter `attach: foreground`: the bot is the foreground agent's behavior, not a named agent. */
  readonly foreground: boolean;
  /** Where one named instance lives. Session unless the frontmatter says otherwise. */
  readonly recipeScope: BotScope;
  readonly description: string;
  readonly instructions: string;
  /** Declared tool ceiling. `null` when the file does not declare one. */
  readonly tools: readonly string[] | null;
  readonly behavior: ResolvedBehavior | null;
};

export type ResolvedSurface = {
  readonly bots: readonly ResolvedBot[];
  readonly skills: readonly string[];
  /** Model-tool program. Null when the manifest declares none. */
  readonly abi: { readonly path: string; readonly source: string } | null;
  readonly states: readonly {
    readonly scope: "session" | "project" | "global";
    readonly path: string;
    readonly source: string;
  }[];
  readonly mcp: readonly {
    readonly name: string;
    readonly visibility: "private" | "public";
  }[];
};

function readJailed(
  root: string,
  spec: string,
  fromFile?: string,
  immutable?: boolean,
): { readonly path: string; readonly source: string } {
  const base = fromFile == null ? root : dirname(fromFile);
  const path = jailedInside(root, resolve(base, spec));
  PluginSurfaceError.invariant(path != null, `package escape: ${spec}`);
  PluginSurfaceError.invariant(hasCachedPluginText(path) || existsSync(path), `missing source: ${spec}`);
  return { path, source: readPluginText(path, immutable) };
}

function frontmatter(text: string): {
  readonly head: Record<string, unknown>;
  readonly body: string;
} {
  const split = splitFrontmatter(text);
  if (split.status === "missing") return { head: {}, body: split.body };
  if (split.status === "unterminated") throw new PluginSurfaceError("unterminated frontmatter");
  if (split.status === "invalid-yaml") throw split.error;
  if (split.status === "non-map") throw new PluginSurfaceError("frontmatter must be a map");
  return { head: split.head, body: split.body };
}

export function parseBehaviorBlock(raw: unknown): BehaviorSelection | null {
  if (raw == null) return null;
  const parsed = behaviorSelectionSchema.safeParse(raw);
  PluginSurfaceError.invariant(parsed.success, "invalid behavior configuration");
  return parsed.data;
}

export function resolvePackageSurface(root: string, options?: { readonly immutable?: boolean }): ResolvedSurface {
  const cache = activePluginArtifactCache();
  const resolvedRoot = resolve(root);
  const useImmutable = options?.immutable === true || isImmutablePluginRoot(resolvedRoot);
  if (useImmutable) {
    const cached = cache.surfaceCache.get(resolvedRoot);
    if (cached !== undefined) return cached;
  }
  const manifest = pluginManifestSchema.parse(
    JSON.parse(readPluginText(resolve(resolvedRoot, "plugin.json"), useImmutable)),
  );
  const ext = manifest.extensions["tools.inhuman"];
  const bots = ext.bots.map((spec): ResolvedBot => {
    const file = readJailed(resolvedRoot, spec, undefined, useImmutable);
    const { head, body } = frontmatter(file.source);
    PluginSurfaceError.invariant(
      head.attach == null || head.attach === "foreground",
      'bot attach must be "foreground"',
    );
    const foreground = head.attach === "foreground";
    const declaredScope = head.recipeScope ?? head.scope;
    PluginSurfaceError.invariant(declaredScope == null || !foreground, "a foreground bot has no recipe scope");
    let recipeScope: BotScope = "session";
    if (declaredScope != null) {
      PluginSurfaceError.invariant(
        declaredScope === "session" || declaredScope === "project" || declaredScope === "global",
        "recipe scope must be session, project, or global",
      );
      recipeScope = declaredScope;
    }
    let tools: readonly string[] | null = null;
    if (head.tools != null) {
      PluginSurfaceError.invariant(Array.isArray(head.tools), "bot tools must be a list of names");
      const items: readonly unknown[] = head.tools;
      const names: string[] = [];
      for (const item of items) {
        PluginSurfaceError.invariant(typeof item === "string", "bot tools must be a list of names");
        names.push(item);
      }
      tools = names;
    }
    const shape = {
      path: file.path,
      name: basename(file.path, extname(file.path)),
      foreground,
      recipeScope,
      description: typeof head.description === "string" ? head.description : "",
      instructions: body.trim(),
      tools,
    };
    const behavior = parseBehaviorBlock(head.behavior);
    if (behavior == null) return { ...shape, behavior: null };
    const program = readJailed(resolvedRoot, behavior.program, file.path, useImmutable);
    const environment =
      behavior.environment == null ? "" : readJailed(resolvedRoot, behavior.environment, file.path, useImmutable).path;
    return {
      ...shape,
      behavior: {
        ...behavior,
        programPath: program.path,
        programSource: program.source,
        environmentPath: environment,
      },
    };
  });
  const states = (["session", "project", "global"] as const).flatMap((scope) => {
    const spec = ext.states?.[scope];
    if (spec == null) return [];
    const file = readJailed(resolvedRoot, spec, undefined, useImmutable);
    return [{ scope, path: file.path, source: file.source }];
  });
  for (const skill of ext.skills) {
    const path = jailedInside(resolvedRoot, resolve(resolvedRoot, skill));
    PluginSurfaceError.invariant(path != null, `package escape: ${skill}`);
    const alreadyKnown = useImmutable && (cache.warmedPaths.has(path) || hasCachedPluginText(path));
    PluginSurfaceError.invariant(alreadyKnown || existsSync(path), `missing source: ${skill}`);
  }
  const surface: ResolvedSurface = {
    bots,
    skills: ext.skills,
    abi: ext.abi == null ? null : readJailed(resolvedRoot, ext.abi, undefined, useImmutable),
    states,
    mcp: ext.mcp.map((server) => ({
      name: server.name,
      visibility: server.visibility,
    })),
  };
  if (useImmutable) {
    cache.surfaceCache.set(resolvedRoot, surface);
  }
  return surface;
}

export type ResolvedPluginSkill = {
  readonly pluginName: string;
  readonly name: string;
  readonly description: string;
  readonly location: string;
  readonly source: string;
};

/** Resolve and validate markdown skills declared in `extensions["tools.inhuman"].skills`. */
export function resolvePluginSkills(
  packages: ReadonlyArray<{ readonly name: string; readonly root: string; readonly immutable?: boolean }>,
): readonly ResolvedPluginSkill[] {
  const out: ResolvedPluginSkill[] = [];
  for (const pkg of packages) {
    let surface: ResolvedSurface;
    try {
      surface = resolvePackageSurface(pkg.root, { immutable: pkg.immutable });
    } catch {
      continue;
    }
    if (surface.skills.length === 0) continue;
    const useImmutable = pkg.immutable === true || isImmutablePluginRoot(pkg.root);
    for (const spec of surface.skills) {
      const target = jailedInside(pkg.root, resolve(pkg.root, spec));
      if (target === null) continue;
      let skillFile: string | null = null;
      let dirName = "";
      if (basename(target) === "SKILL.md") {
        skillFile = target;
        dirName = basename(dirname(target));
      } else {
        const dirSkillFile = jailedInside(pkg.root, join(target, "SKILL.md"));
        const dirHasSkill =
          dirSkillFile !== null && ((useImmutable && hasCachedPluginText(dirSkillFile)) || existsSync(dirSkillFile));
        if (dirHasSkill) {
          skillFile = dirSkillFile;
          dirName = basename(target);
        } else {
          const isPlainFile =
            (useImmutable && hasCachedPluginText(target)) || (existsSync(target) && statSync(target).isFile());
          if (isPlainFile) {
            skillFile = target;
            dirName = basename(target, extname(target));
          }
        }
      }
      if (skillFile === null || dirName === "") continue;
      const available = (useImmutable && hasCachedPluginText(skillFile)) || existsSync(skillFile);
      if (!available) continue;
      let source: string;
      try {
        source = readPluginText(skillFile, useImmutable);
      } catch {
        continue;
      }
      const parsed = parseSkillMarkdown(source, dirName);
      if (parsed === null) continue;
      out.push({
        pluginName: pkg.name,
        name: parsed.name,
        description: parsed.description,
        location: `plugin://${encodeURIComponent(pkg.name)}/${encodeURIComponent(parsed.name)}`,
        source,
      });
    }
  }
  return out;
}
