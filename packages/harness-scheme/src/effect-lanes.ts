/**
 * Effect-lane ("fiber") failure isolation for `scheme_repl`.
 *
 * Inside a single `scheme_repl` tick, read-only calls (`lane === null`) never
 * taint any lane and are never blocked by a prior failure. Mutating calls are
 * grouped into independent state lanes:
 *   - `local`: file mutations (`write_file`, `edit_file`) and non-read-only `shell`
 *   - `mcp:<connectionKey>`: mutating calls to a specific MCP server
 *   - `plugin:<pluginName>`: mutating calls to a specific plugin (e.g. `tasks`)
 *
 * When a mutating call on a lane fails, that lane is marked tainted for the rest
 * of the tick. Any later mutating call targeting the same lane is refused before
 * execution with an explicit explanation instead of mutating unpredictable state,
 * while read-only calls and mutations on *other* lanes keep running normally.
 */
import { clusterOf, mcpReadFloorAllows } from "@inhuman.tools/harness-model";
import type { CatalogEntry } from "@inhuman.tools/turn/catalog";

export type EffectLane = {
  readonly id: string;
  readonly label: string;
};

export type TaintedLane = {
  readonly tool: string;
  readonly label: string;
};

const LOCAL_LANE: EffectLane = {
  id: "local",
  label: "local workspace (files/shell)",
};

const SIMPLE_READONLY_CMDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "which",
  "whoami",
  "id",
  "uname",
  "hostname",
  "date",
  "env",
  "printenv",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "cut",
  "uniq",
  "tr",
  "diff",
  "cmp",
  "comm",
  "readlink",
  "realpath",
  "dirname",
  "basename",
  "du",
  "df",
  "ps",
  "tree",
  "jq",
  "nl",
  "rev",
  "fold",
  "fmt",
  "column",
  "hexdump",
  "xxd",
  "od",
  "strings",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
  "sha1sum",
  "cksum",
  "lsblk",
  "lscpu",
  "uptime",
  "free",
  "nproc",
  "arch",
  "tty",
  "groups",
]);

const FIND_MUTATING_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "merge-base",
  "rev-list",
  "name-rev",
  "check-ignore",
  "for-each-ref",
  "symbolic-ref",
  "show-ref",
  "count-objects",
  "diff-files",
  "diff-index",
  "diff-tree",
  "verify-commit",
  "verify-tag",
]);

const GIT_BRANCH_READONLY_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--points-at",
  "--color",
  "--no-color",
]);

const GIT_TAG_MUTATING_FLAGS = new Set(["-d", "--delete", "-f", "--force", "-a", "-s", "-u", "-m", "-F"]);
const GIT_CONFIG_READONLY_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
const GIT_CONFIG_MUTATING_FLAGS = new Set([
  "--unset",
  "--unset-all",
  "--add",
  "--replace-all",
  "--remove-section",
  "--rename-section",
  "--edit",
  "-e",
]);

const ENV_ASSIGNMENT = /^[A-Z_]\w*=/i;

type ShellToken = { readonly kind: "word"; readonly value: string; readonly raw: string } | { readonly kind: "sep" };

/**
 * Tokenize a POSIX shell command conservatively. Returns `null` if any
 * unquoted construct could hide side effects (redirects other than 2>&1 /
 * 2>/dev/null, command substitution, subshells, backgrounding, unmatched quotes).
 */
function tokenizeConservativeShell(command: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let current = "";
  let raw = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (!inWord) return;
    tokens.push({ kind: "word", value: current, raw });
    current = "";
    raw = "";
    inWord = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        raw += ch;
      } else {
        current += ch;
        raw += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        if (next === undefined) return null;
        current += next;
        raw += ch + next;
        i += 1;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) return null;
      if (ch === '"') {
        quote = null;
        raw += ch;
      } else {
        current += ch;
        raw += ch;
      }
      continue;
    }

    // Unquoted mode
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      continue;
    }
    if (ch === "\n" || ch === ";") {
      flush();
      tokens.push({ kind: "sep" });
      continue;
    }
    if (ch === "|") {
      flush();
      if (next === "|") i += 1;
      tokens.push({ kind: "sep" });
      continue;
    }
    if (ch === "&") {
      if (next === "&") {
        flush();
        tokens.push({ kind: "sep" });
        i += 1;
        continue;
      }
      // Backgrounding `&` or `&>` redirect
      return null;
    }
    if (ch === "`" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }
    if (ch === "$" && next === "(") {
      return null;
    }
    if (ch === "<") {
      // Reject process substitution `<(` and read-write `<>`; allow simple `<` input redirect
      if (next === "(" || next === ">") return null;
      flush();
      continue;
    }
    if (ch === ">") {
      // Only allow harmless stderr discard/merge when explicitly written as `2>&1` or `2>/dev/null`
      if (inWord && raw === "2") {
        const rest = command.slice(i);
        if (rest.startsWith(">&1") && (rest.length === 3 || /[\s;|&]/.test(rest[3]!))) {
          current = "";
          raw = "";
          inWord = false;
          i += 2;
          continue;
        }
        if (rest.startsWith(">/dev/null") && (rest.length === 10 || /[\s;|&]/.test(rest[10]!))) {
          current = "";
          raw = "";
          inWord = false;
          i += 9;
          continue;
        }
      }
      return null;
    }
    if (ch === "'") {
      quote = "'";
      inWord = true;
      raw += ch;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      inWord = true;
      raw += ch;
      continue;
    }
    if (ch === "\\") {
      if (next === undefined) return null;
      inWord = true;
      current += next;
      raw += ch + next;
      i += 1;
      continue;
    }
    if (ch === "#" && !inWord) {
      // Shell comment to end of line
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }

    inWord = true;
    current += ch;
    raw += ch;
  }

  if (quote !== null) return null;
  flush();
  return tokens;
}

function isReadOnlyGit(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
      i += 2;
      continue;
    }
    if (
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=") ||
      arg === "--no-pager" ||
      arg === "-P" ||
      arg === "--literal-pathspecs" ||
      arg === "--no-optional-locks"
    ) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) return false;
    break;
  }
  const sub = args[i];
  if (sub === undefined) return false;
  const rest = args.slice(i + 1);
  if (GIT_READONLY_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch") {
    return rest.every(
      (arg) =>
        GIT_BRANCH_READONLY_FLAGS.has(arg) ||
        arg.startsWith("--sort=") ||
        arg.startsWith("--format=") ||
        arg.startsWith("--color="),
    );
  }
  if (sub === "tag") {
    if (rest.length === 0) return true;
    if (rest.some((arg) => GIT_TAG_MUTATING_FLAGS.has(arg))) return false;
    return rest.some((arg) => arg === "-l" || arg === "--list");
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return true;
    return rest[0] === "show" || rest[0] === "get-url";
  }
  if (sub === "config") {
    if (rest.some((arg) => GIT_CONFIG_MUTATING_FLAGS.has(arg))) return false;
    return rest.some((arg) => GIT_CONFIG_READONLY_FLAGS.has(arg));
  }
  return false;
}

function isReadOnlySegment(words: readonly { value: string; raw: string }[]): boolean {
  let idx = 0;
  while (idx < words.length && ENV_ASSIGNMENT.test(words[idx]!.value) && !words[idx]!.raw.startsWith("'")) {
    idx += 1;
  }
  const head = words[idx];
  if (head === undefined) return false;
  if (head.value.includes("$")) return false;
  const slash = head.value.lastIndexOf("/");
  const cmd = slash === -1 ? head.value : head.value.slice(slash + 1);
  const args = words.slice(idx + 1).map((word) => word.value);

  if (SIMPLE_READONLY_CMDS.has(cmd)) return true;
  if (cmd === "sort") {
    return !args.some(
      (arg) => arg === "-o" || arg.startsWith("-o") || arg === "--output" || arg.startsWith("--output="),
    );
  }
  if (cmd === "find") {
    return !args.some((arg) => FIND_MUTATING_FLAGS.has(arg));
  }
  if (cmd === "git") {
    return isReadOnlyGit(args);
  }
  return false;
}

/**
 * Conservative read-only check for `/bin/sh` commands.
 * Any unrecognized command, redirection, or shell metacharacter returns `false`
 * so mutating shell calls stay on the `local` workspace lane.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  if (command.trim() === "") return false;
  const tokens = tokenizeConservativeShell(command);
  if (tokens === null || tokens.length === 0) return false;

  const segments: { value: string; raw: string }[][] = [];
  let current: { value: string; raw: string }[] = [];
  for (const token of tokens) {
    if (token.kind === "sep") {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push({ value: token.value, raw: token.raw });
    }
  }
  if (current.length > 0) segments.push(current);
  if (segments.length === 0) return false;

  return segments.every((segment) => isReadOnlySegment(segment));
}

/**
 * Classify a tool call into its mutating effect lane, or `null` when read-only.
 */
export function effectLaneOf(
  name: string,
  entry: CatalogEntry | undefined,
  args: Readonly<Record<string, unknown>>,
): EffectLane | null {
  const cluster = clusterOf(name);
  if (cluster === "read") return null;
  if (name === "web_search" || name === "web_extract") return null;

  if (cluster === "write") return LOCAL_LANE;
  if (cluster === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    return isReadOnlyShellCommand(command) ? null : LOCAL_LANE;
  }

  if (entry?.source.kind === "connection") {
    if (entry.class === "read" && mcpReadFloorAllows(entry.source.serverToolName)) return null;
    const key = entry.source.connectionKey;
    return { id: `mcp:${key}`, label: `MCP server '${key}'` };
  }

  if (entry?.class === "read" || entry?.class === "meta") return null;

  if (entry?.source.kind === "pack") {
    const plugin = entry.source.pluginName;
    return { id: `plugin:${plugin}`, label: `plugin '${plugin}'` };
  }

  return LOCAL_LANE;
}

export function laneTaintedError(name: string, prior: TaintedLane): Error {
  return new Error(
    `${name} was not executed: an earlier call on the ${prior.label} lane (${prior.tool}) failed, so subsequent mutations on this lane are skipped to avoid unpredictable state.`,
  );
}
