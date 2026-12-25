/**
 * The kernel folder is itself an npm project: `inhuman install` runs `npm install --save` in it. npm rejects
 * `workspace:` specs, so the seeded dependency ranges must be real semver ranges.
 */
import { mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const FALLBACK_RANGE = "^0.1.0";
export const REMOVED_SEEDS_FIELD = "inhumanRemovedSeeds";

/** Packages every kernel starts with, by name. The range comes from the copy this daemon resolves. */
export const KERNEL_SEED_PACKAGES = [
  "@inhuman.tools/plugin-tasks",
  "@inhuman.tools/plugin-fusion",
  "@inhuman.tools/plugin-goal",
  "@inhuman.tools/plugin-offload-tingle",
] as const;

export function isSeedPackage(name: string): name is (typeof KERNEL_SEED_PACKAGES)[number] {
  return (KERNEL_SEED_PACKAGES as readonly string[]).includes(name);
}

/** Package root on disk for a bundled seed package, or null if not a seed package or not resolvable. */
export function resolveSeedPackageRoot(
  name: string,
  require: NodeJS.Require = createRequire(import.meta.url),
): string | null {
  if (!isSeedPackage(name)) return null;
  try {
    return dirname(require.resolve(`${name}/package.json`));
  } catch {
    return null;
  }
}

/** Ensure `<kernelRoot>/node_modules/<npmName>` links to `packageRoot`. */
export function linkSeedPackage(kernelRoot: string, npmName: string, packageRoot: string): void {
  const dest = join(kernelRoot, "node_modules", npmName);
  mkdirSync(dirname(dest), { recursive: true });
  // existsSync follows links. A dangling symlink looks absent, and symlinkSync then throws EEXIST.
  try {
    if (readlinkSync(dest) === packageRoot) return;
    unlinkSync(dest);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "EINVAL") return;
    if (code !== "ENOENT") throw error;
  }
  symlinkSync(packageRoot, dest);
}

/** `^<version>` of the resolved package, or the fixed fallback when it cannot be resolved. */
export function seedRange(name: string, require: NodeJS.Require = createRequire(import.meta.url)): string {
  try {
    const manifest = require(`${name}/package.json`) as { version?: unknown };
    if (typeof manifest.version === "string" && /^\d+\.\d+\.\d+/.test(manifest.version)) {
      return `^${manifest.version}`;
    }
  } catch {
    /* not resolvable: fall back */
  }
  return FALLBACK_RANGE;
}

export function readRemovedSeeds(pkg: unknown): Set<string> {
  if (pkg == null || typeof pkg !== "object" || Array.isArray(pkg)) return new Set();
  const raw = (pkg as Record<string, unknown>)[REMOVED_SEEDS_FIELD];
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((item): item is string => typeof item === "string" && isSeedPackage(item)));
}

export function adjustKernelRemovedSeed(kernelRoot: string, action: "record" | "clear", npmName: string): void {
  if (!isSeedPackage(npmName)) return;
  const manifestPath = join(kernelRoot, "package.json");
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    return;
  }
  const current = readRemovedSeeds(raw);
  if (action === "record") {
    if (current.has(npmName)) return;
    current.add(npmName);
  } else {
    if (!current.has(npmName)) return;
    current.delete(npmName);
  }
  if (current.size === 0) {
    delete raw[REMOVED_SEEDS_FIELD];
  } else {
    raw[REMOVED_SEEDS_FIELD] = [...current].sort();
  }
  writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
}

/** Add missing seed packages and rewrite any `workspace:` spec to a real range. Returns whether anything changed. */
export function healKernelDependencies(
  deps: Record<string, string>,
  resolveRange: (name: string) => string = (name) => seedRange(name),
  removedSeeds: ReadonlySet<string> = new Set(),
): boolean {
  let changed = false;
  for (const name of KERNEL_SEED_PACKAGES) {
    if (removedSeeds.has(name)) continue;
    const recorded = deps[name];
    if (recorded != null && !recorded.startsWith("workspace:")) continue;
    deps[name] = resolveRange(name);
    changed = true;
  }
  for (const [name, range] of Object.entries(deps)) {
    if (!range.startsWith("workspace:")) continue;
    deps[name] = resolveRange(name);
    changed = true;
  }
  return changed;
}
