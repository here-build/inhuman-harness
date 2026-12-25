/**
 * The project layer of the authorization table: `<repo>/.inhuman/authorization.json`. Anyone with
 * repo access can write it, so it can only tighten (the resolution table enforces that), and it is
 * loaded without a trust check. A file that does not parse is a tightening to "a person decides"
 * (the model layer reads the raw text and marks it invalid), never "ignored". The agent cannot write
 * the file: `.inhuman/authorization.json` is on the dist `write_block` list.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** How often a running session looks at the project file again. */
export const PROJECT_LAYER_POLL_MS = 2_000;

type CachedAuth = { readonly mtimeMs: number; readonly size: number; readonly ino: number; readonly text: string };
const projectAuthCache = new Map<string, CachedAuth>();

/** Raw text of the file, or "" when there is none. A read error other than "missing" is a tightening. */
export function readProjectAuthorization(projectPath: string): string {
  const filePath = join(projectPath, ".inhuman", "authorization.json");
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return "\0unreadable";
    const cached = projectAuthCache.get(filePath);
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
      return cached.text;
    }
    const raw = readFileSync(filePath, "utf8");
    const text = raw.trim() === "" ? "" : raw;
    projectAuthCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, text });
    return text;
  } catch (error) {
    projectAuthCache.delete(filePath);
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return "";
    // Unreadable (permissions, a directory): same as unparseable.
    return "\0unreadable";
  }
}
