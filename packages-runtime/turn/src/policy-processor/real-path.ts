/**
 * Host half of file-path policy. The floor is pure and lexical; the tool opens whatever the
 * filesystem says. A link inside the root that points at `.env` is named `notes.txt` to the floor
 * and opens `.env` for the tool. This resolves symlinks (the deepest existing ancestor, so a
 * write to a not-yet-created file under a linked directory resolves too) and re-expresses the
 * result against the real root, so both spellings can be judged and the stricter verdict kept.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import nodePath from "node:path";

import { workspacePath } from "@inhuman.tools/harness-model";
import type { WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import type { PathResolution } from "@inhuman.tools/policy/floor";

type RealSync = { readonly real: string; readonly existingDepth: number } | { readonly uncertain: true };

const SHELL_META = /[*?[{]/;

function realpathAncestorSync(
  absolute: string,
): { readonly real: string; readonly tail: readonly string[] } | { readonly uncertain: true } {
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return { real: realpathSync(current), tail: rest.toReversed() };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { uncertain: true };
      const parent = nodePath.dirname(current);
      if (parent === current) return { uncertain: true };
      rest.push(nodePath.basename(current));
      current = parent;
    }
  }
}

function resolveSegmentsSync(anchorAbs: string, initialSegments: readonly string[], hopBudget = 40): RealSync {
  let current = anchorAbs;
  let remaining = [...initialSegments];
  let hops = 0;
  for (let i = 0; i < remaining.length; i++) {
    const seg = remaining[i]!;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      current = nodePath.dirname(current);
      continue;
    }
    const next = current === "/" ? `/${seg}` : `${current}/${seg}`;
    try {
      const st = lstatSync(next);
      if (st.isSymbolicLink()) {
        if (++hops > hopBudget) return { uncertain: true };
        const target = readlinkSync(next);
        const rest = remaining.slice(i + 1);
        if (nodePath.isAbsolute(target)) {
          current = "/";
          remaining = [...target.split("/"), ...rest];
        } else {
          remaining = [...target.split("/"), ...rest];
        }
        i = -1;
        continue;
      }
      current = st.isDirectory() ? realpathSync(next) : nodePath.join(realpathSync(current), seg);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { uncertain: true };
      let missing = current;
      for (const part of remaining.slice(i)) {
        if (part === "" || part === ".") continue;
        missing = part === ".." ? nodePath.dirname(missing) : nodePath.join(missing, part);
      }
      return { real: missing, existingDepth: i };
    }
  }
  return { real: current, existingDepth: remaining.length };
}

/**
 * Synchronous counterpart for Bash file operands and redirects when a local `WorkspaceEnvPort`
 * with `resolveCanonicalPathSync` is bound and the effective root is absolute. Uses host `node:fs`
 * (`lstatSync`/`readlinkSync`/`realpathSync`); virtual ports that must avoid touching host fs
 * should omit `resolveCanonicalPathSync`.
 */
export function resolveWorkspacePathSync(rootPath: string, raw: string, env?: WorkspaceEnvPort): PathResolution {
  if (env?.resolveCanonicalPathSync == null) return undefined;
  const effectiveRoot = env.logicalRoot.trim() ? env.logicalRoot : rootPath;
  if (effectiveRoot.trim() === "" || !nodePath.isAbsolute(effectiveRoot)) return undefined;
  if (raw.trim() === "" || raw.includes("\0") || raw.includes("$") || raw.startsWith("~")) return undefined;
  if (raw.length > 4096) return { uncertain: true };

  const rootAnc = realpathAncestorSync(nodePath.resolve(effectiveRoot));
  if ("uncertain" in rootAnc) return { uncertain: true };
  const realRoot = rootAnc.tail.length === 0 ? rootAnc.real : nodePath.join(rootAnc.real, ...rootAnc.tail);

  const slash = raw.replaceAll("\\", "/");
  const allSegments = slash.split("/");
  const metaIndex = allSegments.findIndex((seg) => SHELL_META.test(seg));
  const prefixSegments = metaIndex === -1 ? allSegments : allSegments.slice(0, metaIndex);
  const suffix = metaIndex === -1 ? "" : allSegments.slice(metaIndex).join("/");

  const resolvedPrefix = slash.startsWith("/")
    ? resolveSegmentsSync("/", prefixSegments)
    : resolveSegmentsSync(rootAnc.real, [...rootAnc.tail, ...prefixSegments]);
  if ("uncertain" in resolvedPrefix) return { uncertain: true };

  const mappedPrefix = workspacePath(realRoot, resolvedPrefix.real);
  const resolved =
    suffix === ""
      ? mappedPrefix
      : mappedPrefix === "."
        ? suffix
        : mappedPrefix.endsWith("/")
          ? `${mappedPrefix}${suffix}`
          : `${mappedPrefix}/${suffix}`;
  const lexical = workspacePath(effectiveRoot, raw);
  // `normalizePath` marks any uncollapsed `..` unresolvable (`ask`), so return `{ resolved }` whenever
  // `prefixSegments` contains `..` even on non-symlinked workspaces where `resolved === lexical`.
  return resolved === lexical && !prefixSegments.includes("..") ? undefined : { resolved };
}

export async function realpathDeepest(absolute: string, env?: WorkspaceEnvPort): Promise<string> {
  if (env?.resolveCanonicalPath == null) {
    return absolute;
  }
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await env.resolveCanonicalPath(current);
      if (real != null) {
        return rest.length === 0 ? real : nodePath.join(real, ...rest.toReversed());
      }
    } catch {
      // Walk up to deepest existing ancestor below.
    }
    const parent = nodePath.dirname(current);
    if (parent === current) return absolute;
    rest.push(nodePath.basename(current));
    current = parent;
  }
}

/**
 * Workspace-relative spelling of the file the OS or VFS would open for `raw`, or undefined when it
 * is the same as the lexical spelling (nothing to add).
 */
export async function resolvedWorkspacePath(
  rootPath: string,
  raw: string,
  env?: WorkspaceEnvPort,
): Promise<string | undefined> {
  if (env?.resolveCanonicalPath == null) return undefined;
  const effectiveRoot = env.logicalRoot.trim() ? env.logicalRoot : rootPath;
  if (effectiveRoot.trim() === "" || !nodePath.isAbsolute(effectiveRoot)) return undefined;
  const lexical = workspacePath(effectiveRoot, raw);
  const absolute = nodePath.resolve(effectiveRoot, raw.trim() === "" ? "." : raw);
  const realRoot = await realpathDeepest(effectiveRoot, env);
  const realFile = await realpathDeepest(absolute, env);
  const resolved = workspacePath(realRoot, realFile);
  return resolved === lexical ? undefined : resolved;
}
