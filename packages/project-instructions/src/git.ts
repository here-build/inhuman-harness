import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const GITDIR_LINE = /^gitdir:\s*(\S.*)$/m;

/** A `.git` directory, or a file whose `gitdir:` line resolves. A stray file does not count. */
export function gitDirOf(root: string): string | null {
  const dot = join(root, ".git");
  try {
    const st = statSync(dot);
    if (st.isDirectory()) return dot;
    if (!st.isFile()) return null;
    const match = GITDIR_LINE.exec(readFileSync(dot, "utf8"));
    const line = match?.[1];
    if (line == null) return null;
    return resolve(root, line.trim());
  } catch {
    return null;
  }
}

/** Walk upward from `start` until a directory containing a valid `.git` directory or `gitdir:` file is found. */
export function findGitRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (gitDirOf(dir) != null) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
