/**
 * Executable identity for the floor. Path-form argv0 is the named command
 * iff `which` returns the same path; otherwise it stays a path.
 * In-process PATH walk cached only against the current PATH string (no
 * subprocess spawn, auto-invalidated if PATH changes).
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import { resolveKnown, type Which } from "@inhuman.tools/policy-bash-disassembler";

let cachedPathEnv: string | undefined;
let cachedWhich = new Map<string, string | undefined>();

function resolveExecutableOnPath(name: string, pathEnv: string): string | undefined {
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir === "" ? "." : rawDir;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing or not executable in this PATH segment.
    }
  }
  return undefined;
}

export function whichOnPath(name: string): string | undefined {
  if (name === "" || name.includes("/") || name.includes("\0")) return undefined;
  const pathEnv = process.env["PATH"] ?? "";
  if (pathEnv !== cachedPathEnv) {
    cachedPathEnv = pathEnv;
    cachedWhich = new Map();
  }
  if (cachedWhich.has(name)) return cachedWhich.get(name);
  const found = resolveExecutableOnPath(name, pathEnv);
  cachedWhich.set(name, found);
  return found;
}

/** Path-form argv0 rewritten to the known name, or the original token. */
export function identityName(raw: string, known: ReadonlySet<string>, which: Which | undefined): string {
  return resolveKnown(raw, known, which) ?? raw;
}

export { type Which } from "@inhuman.tools/policy-bash-disassembler";
