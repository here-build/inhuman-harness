/**
 * Project and user instruction files.
 *
 * Discovery follows the shape the other harnesses converged on, with one
 * explicit rule for the case they each resolve differently: a directory that
 * has both `AGENTS.md` and `CLAUDE.md` contributes both, agents first. A
 * directory contributes at most one file per family, so `AGENTS.override.md`
 * replaces `AGENTS.md` there and `.claude/CLAUDE.md` replaces `CLAUDE.md`.
 *
 * Also discovers ecosystem rule files (`GEMINI.md`, `.cursorrules`,
 * `.github/copilot-instructions.md`, `.cursor/rules/*.mdc`), expands
 * root-jailed `@path/to/file.md` include directives, and supports lazy
 * scoped discovery along touched file paths.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { findGitRoot } from "./git.js";

const BYTE_CAP = 32 * 1024;
const MAX_INCLUDE_DEPTH = 4;

const AGENTS_NAMES = ["AGENTS.override.md", "AGENTS.md"] as const;
const CLAUDE_NAMES = [join(".claude", "CLAUDE.md"), "CLAUDE.md"] as const;

export type InstructionSource = {
  readonly path: string;
  readonly text: string;
};

export type ScopedInstructionsOptions = {
  /** Base directory already covered by `discoverInstructions(cwd)`. Defaults to `workspaceRoot`. */
  readonly cwd?: string;
  /** Maximum combined bytes to return. Defaults to 32 KiB. */
  readonly byteCap?: number;
  /** File paths already loaded, to skip as duplicates. */
  readonly excludePaths?: ReadonlySet<string>;
};

type MdcRule = {
  readonly path: string;
  readonly alwaysApply: boolean;
  readonly globs: readonly string[];
  readonly body: string;
};

/** User files, then project files from the git root down to `cwd`. */
export function discoverInstructions(cwd: string): readonly InstructionSource[] {
  const here = canonical(cwd);
  const root = gitRoot(here) ?? here;
  const sources: InstructionSource[] = [];
  const seen = new Set<string>();
  let used = 0;

  const take = (filePath: string, jailRoots: readonly string[], rawText?: string): void => {
    if (filePath === "" || used >= BYTE_CAP) return;
    const canonPath = canonical(filePath);
    if (seen.has(canonPath)) return;
    const initialText = rawText ?? readInstruction(filePath);
    if (initialText == null) return;
    seen.add(canonPath);
    const room = BYTE_CAP - used;
    const expanded = expandIncludes(initialText, filePath, {
      jailRoots,
      visited: new Set([canonPath]),
      depth: 0,
      maxBytes: room + 1,
    });
    const body = Buffer.byteLength(expanded) > room ? truncate(expanded, room) : expanded;
    if (body.trim() === "") return;
    sources.push({ path: filePath, text: body });
    used += Buffer.byteLength(body);
  };

  const home = canonical(homedir());
  const inhumanDir = canonical(process.env.INHUMAN_HOME?.trim() || join(home, ".inhuman"));
  const userJails = [home, inhumanDir];
  for (const name of AGENTS_NAMES) {
    const path = join(inhumanDir, name);
    if (!existsAsFile(path)) continue;
    take(path, userJails);
    break;
  }
  const userClaude = join(home, ".claude", "CLAUDE.md");
  if (existsAsFile(userClaude)) take(userClaude, userJails);

  const projectJails = [root];
  for (const dir of walkDown(root, here)) {
    take(firstExisting(dir, AGENTS_NAMES), projectJails);
    take(firstExisting(dir, CLAUDE_NAMES), projectJails);
    const local = join(dir, "CLAUDE.local.md");
    if (existsAsFile(local)) take(local, projectJails);
    const gemini = join(dir, "GEMINI.md");
    if (existsAsFile(gemini)) take(gemini, projectJails);
    const cursorRules = join(dir, ".cursorrules");
    if (existsAsFile(cursorRules)) take(cursorRules, projectJails);
    const copilot = join(dir, ".github", "copilot-instructions.md");
    if (existsAsFile(copilot)) take(copilot, projectJails);
    for (const rule of readCursorMdcRules(dir)) {
      if (rule.alwaysApply) {
        take(rule.path, projectJails, rule.body);
      }
    }
  }
  return sources;
}

/**
 * Lazily discovers nested subdirectory instruction files (`AGENTS.md`,
 * `CLAUDE.md`, etc.) along `touchedPaths` below `cwd`, plus `.cursor/rules/*.mdc`
 * files whose `globs` match any of `touchedPaths`, deduplicated.
 */
export function discoverScopedInstructions(
  workspaceRoot: string,
  touchedPaths: readonly string[],
  opts?: ScopedInstructionsOptions,
): readonly InstructionSource[] {
  if (touchedPaths.length === 0) return [];
  const root = canonical(workspaceRoot);
  const baseCwd = opts?.cwd ? canonical(opts.cwd) : root;
  const byteCap = opts?.byteCap ?? BYTE_CAP;

  const sources: InstructionSource[] = [];
  const seen = new Set<string>();
  if (opts?.excludePaths) {
    for (const p of opts.excludePaths) seen.add(canonical(p));
  }
  let used = 0;

  const projectJails = [root];
  const take = (filePath: string, rawText?: string): void => {
    if (filePath === "" || used >= byteCap) return;
    const canonPath = canonical(filePath);
    if (seen.has(canonPath)) return;
    const initialText = rawText ?? readInstruction(filePath);
    if (initialText == null) return;
    seen.add(canonPath);
    const room = byteCap - used;
    const expanded = expandIncludes(initialText, filePath, {
      jailRoots: projectJails,
      visited: new Set([canonPath]),
      depth: 0,
      maxBytes: room + 1,
    });
    const body = Buffer.byteLength(expanded) > room ? truncate(expanded, room) : expanded;
    if (body.trim() === "") return;
    sources.push({ path: filePath, text: body });
    used += Buffer.byteLength(body);
  };

  const coveredDirs = new Set(walkDown(root, baseCwd));
  const nestedDirs: string[] = [];
  const nestedDirSet = new Set<string>();
  const normalizedTouched: { readonly abs: string; readonly relPosix: string }[] = [];

  for (const rawTouched of touchedPaths) {
    if (rawTouched.trim() === "") continue;
    const abs = isAbsolute(rawTouched) ? canonical(rawTouched) : canonical(join(root, rawTouched));
    if (!isInsideDir(abs, root)) continue;
    const relPosix = toPosix(relative(root, abs));
    normalizedTouched.push({ abs, relPosix });

    const targetDir = existsAsDir(abs) ? abs : dirname(abs);
    if (!isInsideDir(targetDir, root)) continue;
    for (const dir of walkDown(root, targetDir)) {
      if (coveredDirs.has(dir) || nestedDirSet.has(dir)) continue;
      nestedDirSet.add(dir);
      nestedDirs.push(dir);
    }
  }

  // 1. Nested subdirectory instruction files along touched paths below cwd.
  for (const dir of nestedDirs) {
    take(firstExisting(dir, AGENTS_NAMES));
    take(firstExisting(dir, CLAUDE_NAMES));
    const local = join(dir, "CLAUDE.local.md");
    if (existsAsFile(local)) take(local);
    const gemini = join(dir, "GEMINI.md");
    if (existsAsFile(gemini)) take(gemini);
    const cursorRules = join(dir, ".cursorrules");
    if (existsAsFile(cursorRules)) take(cursorRules);
    const copilot = join(dir, ".github", "copilot-instructions.md");
    if (existsAsFile(copilot)) take(copilot);
  }

  // 2. `.cursor/rules/*.mdc` files whose `globs` match any touched path.
  const mdcDirs = [...coveredDirs, ...nestedDirs];
  for (const dir of mdcDirs) {
    for (const rule of readCursorMdcRules(dir)) {
      if (rule.globs.length === 0) continue;
      const matches = normalizedTouched.some((touched) => {
        if (!isInsideDir(touched.abs, dir)) return false;
        const relFromRuleDir = toPosix(relative(dir, touched.abs));
        return rule.globs.some((glob) => matchGlob(glob, relFromRuleDir));
      });
      if (matches) {
        take(rule.path, rule.body);
      }
    }
  }

  return sources;
}

type ExpandContext = {
  readonly jailRoots: readonly string[];
  readonly visited: Set<string>;
  readonly depth: number;
  readonly maxBytes: number;
};

/**
 * Expands standalone `@path/to/file.md` lines inside an instruction file.
 * Strictly root-jailed to `jailRoots` (or `homedir()` for explicit `~/...`),
 * cycle-guarded via `visited`, and bounded to `depth <= MAX_INCLUDE_DEPTH`.
 */
function expandIncludes(text: string, sourcePath: string, ctx: ExpandContext): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let approxBytes = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      out.push(line);
      approxBytes += Buffer.byteLength(line) + 1;
      continue;
    }

    if (!inFence && trimmed.startsWith("@") && !/\s/.test(trimmed) && trimmed.length > 1) {
      const rawTarget = trimmed.slice(1);
      if (looksLikeFileInclude(rawTarget)) {
        const resolved = resolveIncludeTarget(rawTarget, sourcePath, ctx.jailRoots);
        if (resolved === null) {
          // Rejected (path-jail escape) — omit directive and never read.
          continue;
        }
        if (ctx.depth >= MAX_INCLUDE_DEPTH) {
          // Depth limit reached — do not expand further.
          continue;
        }
        if (!existsAsFile(resolved)) {
          // Missing file inside jail — leave untouched.
          out.push(line);
          approxBytes += Buffer.byteLength(line) + 1;
          continue;
        }
        const canonTarget = canonical(resolved);
        // Re-verify jail AFTER canonicalizing symlinks.
        const allowedRoots = rawTarget.startsWith("~/") ? [canonical(homedir())] : ctx.jailRoots;
        if (!allowedRoots.some((jail) => isInsideDir(canonTarget, jail))) {
          continue;
        }
        if (ctx.visited.has(canonTarget)) {
          // Cycle or already-included target — skip.
          continue;
        }
        if (approxBytes >= ctx.maxBytes) {
          break;
        }
        const includedRaw = readInstruction(canonTarget);
        if (includedRaw == null || includedRaw === "") continue;
        ctx.visited.add(canonTarget);
        const expandedChild = expandIncludes(includedRaw, canonTarget, {
          jailRoots: allowedRoots,
          visited: ctx.visited,
          depth: ctx.depth + 1,
          maxBytes: Math.max(0, ctx.maxBytes - approxBytes),
        });
        if (expandedChild.trim() !== "") {
          out.push(expandedChild);
          approxBytes += Buffer.byteLength(expandedChild) + 1;
        }
        continue;
      }
    }

    out.push(line);
    approxBytes += Buffer.byteLength(line) + 1;
    if (approxBytes >= ctx.maxBytes) break;
  }

  return out.join("\n").trim();
}

function looksLikeFileInclude(rawTarget: string): boolean {
  return (
    rawTarget.startsWith("./") ||
    rawTarget.startsWith("../") ||
    rawTarget.startsWith("~/") ||
    rawTarget.startsWith("/") ||
    rawTarget.includes("/") ||
    /\.[a-z0-9]{1,8}$/i.test(rawTarget)
  );
}

function resolveIncludeTarget(rawTarget: string, sourcePath: string, jailRoots: readonly string[]): string | null {
  if (rawTarget.startsWith("~/")) {
    const home = canonical(homedir());
    const candidate = resolve(home, rawTarget.slice(2));
    return isInsideDir(candidate, home) ? candidate : null;
  }
  const candidate = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(dirname(sourcePath), rawTarget);
  return jailRoots.some((jail) => isInsideDir(candidate, jail)) ? candidate : null;
}

function readCursorMdcRules(dir: string): readonly MdcRule[] {
  const rulesDir = join(dir, ".cursor", "rules");
  if (!existsAsDir(rulesDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(rulesDir)
      .filter((name) => name.endsWith(".mdc"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
  const rules: MdcRule[] = [];
  for (const name of entries) {
    const filePath = join(rulesDir, name);
    if (!existsAsFile(filePath)) continue;
    const raw = readInstruction(filePath);
    if (raw == null) continue;
    const parsed = parseMdcFrontmatter(raw);
    rules.push({
      path: filePath,
      alwaysApply: parsed.alwaysApply,
      globs: parsed.globs,
      body: parsed.body,
    });
  }
  return rules;
}

function parseMdcFrontmatter(raw: string): {
  readonly alwaysApply: boolean;
  readonly globs: readonly string[];
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(raw);
  if (!match) {
    return { alwaysApply: false, globs: [], body: raw.trim() };
  }
  const fm = match[1];
  const body = match[2].trim();

  let alwaysApply = false;
  const globs: string[] = [];

  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("alwaysApply:")) {
      const val = stripYamlQuotes(trimmed.slice("alwaysApply:".length).trim()).toLowerCase();
      alwaysApply = val === "true";
      continue;
    }

    if (trimmed.startsWith("globs:")) {
      const inline = trimmed.slice("globs:".length).trim();
      if (inline === "") {
        // Multi-line YAML block sequence:
        //   - "src/**/*.ts"
        while (i + 1 < lines.length) {
          const next = (lines[i + 1] ?? "").trimStart();
          if (!next.startsWith("- ")) break;
          const item = stripYamlQuotes(next.slice(2).trim());
          if (item !== "") globs.push(item);
          i += 1;
        }
      } else if (inline.startsWith("[") && inline.endsWith("]")) {
        const inner = inline.slice(1, -1).trim();
        if (inner !== "") {
          for (const part of splitYamlFlowList(inner)) {
            const item = stripYamlQuotes(part.trim());
            if (item !== "") globs.push(item);
          }
        }
      } else {
        // Single string or comma-separated string
        const unquoted = stripYamlQuotes(inline);
        for (const part of splitGlobCommaList(unquoted)) {
          const item = stripYamlQuotes(part.trim());
          if (item !== "") globs.push(item);
        }
      }
    }
  }

  return { alwaysApply, globs, body };
}

function stripYamlQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** Splits comma-separated items while respecting quotes and `{a,b}` brace groups. */
function splitYamlFlowList(inner: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let braceDepth = 0;
  for (const ch of inner) {
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "{") {
      braceDepth += 1;
      cur += ch;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      cur += ch;
    } else if (ch === "," && braceDepth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "") parts.push(cur);
  return parts;
}

function splitGlobCommaList(raw: string): string[] {
  return splitYamlFlowList(raw);
}

function matchGlob(pattern: string, relPosixPath: string): boolean {
  const cleaned = pattern.trim().replace(/^\.\//, "");
  if (cleaned === "") return false;
  const regex = globToRegExp(cleaned);
  if (regex.test(relPosixPath)) return true;
  // Basename match for slashless patterns like `*.tsx`
  if (!cleaned.includes("/")) {
    return regex.test(basename(relPosixPath));
  }
  return false;
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i] ?? "";
    switch (ch) {
      case "*": {
        if (glob[i + 1] === "*") {
          if (glob[i + 2] === "/") {
            out += "(?:.*/)?";
            i += 3;
          } else {
            out += ".*";
            i += 2;
          }
        } else {
          out += "[^/]*";
          i += 1;
        }
        break;
      }
      case "?": {
        out += "[^/]";
        i += 1;
        break;
      }
      case "{": {
        const close = glob.indexOf("}", i + 1);
        if (close === -1) {
          out += "\\{";
          i += 1;
        } else {
          const alts = glob
            .slice(i + 1, close)
            .split(",")
            .map((alt) => escapeRegex(alt));
          out += `(?:${alts.join("|")})`;
          i = close + 1;
        }
        break;
      }
      case "[": {
        const close = glob.indexOf("]", i + 1);
        if (close === -1) {
          out += "\\[";
          i += 1;
        } else {
          const cls = glob.slice(i + 1, close).replace(/^!/, "^");
          out += `[${cls}]`;
          i = close + 1;
        }
        break;
      }
      default: {
        out += escapeRegex(ch);
        i += 1;
        break;
      }
    }
  }
  out += "$";
  return new RegExp(out);
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

function isInsideDir(target: string, dir: string): boolean {
  const rel = relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function firstExisting(dir: string, names: readonly string[]): string {
  for (const name of names) {
    const path = join(dir, name);
    if (existsAsFile(path)) return path;
  }
  return "";
}

function readInstruction(path: string): string | null {
  if (path === "") return null;
  try {
    return readFileSync(path, "utf8")
      .replace(/^\uFEFF/, "")
      .trim();
  } catch {
    return null;
  }
}

function truncate(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  const sliced = buffer
    .subarray(0, bytes)
    .toString("utf8")
    .replace(/\uFFFD$/, "")
    .trimEnd();
  return `${sliced}\n…[truncated]`;
}

/** Directories from `root` down to `cwd`, root first. `cwd` outside `root` stands alone. */
function walkDown(root: string, cwd: string): readonly string[] {
  const fromRoot = relative(root, cwd);
  const inside = fromRoot === "" || (!fromRoot.startsWith("..") && !fromRoot.startsWith("/"));
  const dirs: string[] = [];
  let dir = cwd;
  while (dir !== root) {
    dirs.push(dir);
    if (!inside) break;
    dir = dirname(dir);
  }
  if (inside) dirs.push(root);
  dirs.reverse();
  return dirs;
}

function canonical(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

function gitRoot(cwd: string): string | null {
  const root = findGitRoot(cwd);
  return root == null ? null : canonical(root);
}

function existsAsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function existsAsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export { gitDirOf, findGitRoot } from "./git.js";
