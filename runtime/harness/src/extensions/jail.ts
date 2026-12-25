import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function pathWithin(root: string, target: string): boolean {
  const from = relative(root, target);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

function realRootOf(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

/**
 * Resolve `spec` inside `root`, refusing parent traversal, dangling symlinks,
 * and symlinks that target outside `realpathSync(root)`.
 */
export function jailedInside(root: string, spec: string): string | null {
  const lexicalRoot = resolve(root);
  const realRoot = realRootOf(lexicalRoot);
  const candidate = resolve(lexicalRoot, spec);
  const matchedRoot = pathWithin(lexicalRoot, candidate)
    ? lexicalRoot
    : pathWithin(realRoot, candidate)
      ? realRoot
      : null;
  if (matchedRoot === null) return null;

  try {
    lstatSync(candidate);
    try {
      const realTarget = realpathSync(candidate);
      return pathWithin(realRoot, realTarget) ? realTarget : null;
    } catch {
      return null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }

  // Path does not exist yet: ensure every existing ancestor (e.g. `./behavior`) is symlink-contained too.
  let probe = dirname(candidate);
  while (pathWithin(matchedRoot, probe)) {
    try {
      lstatSync(probe);
      try {
        const realProbe = realpathSync(probe);
        if (!pathWithin(realRoot, realProbe)) return null;
        return candidate;
      } catch {
        return null;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return null;
}
