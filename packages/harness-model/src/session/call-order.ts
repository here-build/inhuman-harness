/**
 * Canonical effect-lane classifier, conservative POSIX read-only shell check,
 * and in-memory promise-pipelined {@link LaneScheduler}.
 *
 * Shared by both `turn` (`RoundPipeline`) and `harness-scheme` (`scheme_repl`)
 * so top-level tool batches and programmatic scripts obey the exact same rules:
 *
 * - Read on path `P` waits only for active writes whose path prefix overlaps `P`
 *   and active mutating `shell` (root `["local"]` barrier).
 * - Write (`write_file` / `edit_file`) on path `P` claims `["local", ...segments]`
 *   and waits for active reads/writes overlapping `P` and active mutating `shell`,
 *   but runs in parallel with writes to disjoint path `Q` and read-only `shell`.
 * - Mutating `shell`, `scheme_repl`, and unknown local tools claim `["local"]`.
 * - `mcp:<server>` read waits only for earlier `mcp:<server>` write; write waits
 *   for all earlier calls on `mcp:<server>`.
 * - `plugin:<name>` mutations serialize within their plugin.
 *
 * Tainting policy: failure or deny on a mutating/destructive call in lane `L`
 * taints subsequent mutating/destructive calls in lane `L` (`lane_tainted`).
 * Read queries on lane `L` continue executing unaffected.
 *
 * Browser-safe: pure TypeScript with no Node imports.
 */
import type { Job } from "@inhuman.tools/expectations";
import { planRoundLanes, type LaneKey, type LanePlanInput } from "@inhuman.tools/harness-core";

import { clusterOf, fileQuestion } from "./cluster.js";
import { AgentCallbackJob } from "./jobs/AgentCallbackJob.js";
import { AgentMessageJob } from "./jobs/AgentMessageJob.js";
import { AgentNotifyJob } from "./jobs/AgentNotifyJob.js";
import { CallJob } from "./jobs/CallJob.js";
import { MCPToolJob } from "./jobs/MCPToolJob.js";
import { ProgrammaticJob } from "./jobs/ProgrammaticJob.js";
import { SystemToolJob } from "./jobs/SystemToolJob.js";
import { WebExtractToolJob } from "./jobs/WebExtractToolJob.js";
import { WebSearchToolJob } from "./jobs/WebSearchToolJob.js";
import { mcpReadFloorAllows } from "./mcp-name-floor.js";
import { isDeclarativeRoundTool } from "./round-facts.js";

export const LANE_TAINTED_CODE = "lane_tainted";

export type EffectLane = {
  readonly id: string;
  readonly label: string;
};

export type TaintedLane = {
  readonly tool: string;
  readonly label: string;
};

/** Structural subset of catalog metadata needed to classify a tool call's lane. */
export type LaneToolEntry = {
  readonly class?: string;
  readonly source?:
    | { readonly kind: "connection"; readonly connectionKey: string; readonly serverToolName: string }
    | { readonly kind: "pack"; readonly pluginName: string }
    | { readonly kind: string };
};

export type LaneClaim = {
  /** State lane identity used for tainting and diagnostics (`local`, `mcp:<key>`, `plugin:<name>`). */
  readonly lane: EffectLane;
  /** Hierarchical scope key; length 1 (`[lane.id]`) is the root barrier for that lane. */
  readonly scope: readonly string[];
  /** True for reads/queries (never taint and never blocked by taint). */
  readonly readOnly: boolean;
  /** True when a path could not be anchored to an absolute root (relative vs absolute overlaps conservatively). */
  readonly unanchored?: boolean;
};

export type LaneClaimFacts = {
  /** Catalog class of a wire name: `read` | `write` | `effect` | `meta`. Undefined when not in the catalog. */
  readonly entryClass: (wireName: string) => string | undefined;
  /** Optional catalog entry lookup (enables `plugin:<name>` lane separation). */
  readonly entryOf?: (wireName: string) => LaneToolEntry | undefined;
  /** Optional remote-MCP predicate. When provided and false, local stdio MCP claims `["local"]`. */
  readonly remoteMcp?: (connectionKey: string) => boolean;
  /** Optional workspace root used to anchor relative paths when `resolvePath` is omitted. */
  readonly root?: string;
  /** Optional canonical path resolver (e.g. symlink-aware workspace path resolution). */
  readonly resolvePath?: (rawPath: string) => string | null;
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
      return null;
    }
    if (ch === "`" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }
    if (ch === "$" && next === "(") {
      return null;
    }
    if (ch === "<") {
      if (next === "(" || next === ">") return null;
      flush();
      continue;
    }
    if (ch === ">") {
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
 * so mutating shell calls stay on the `local` root barrier.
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
  entry: LaneToolEntry | undefined,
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

  if (entry?.source?.kind === "connection") {
    const conn = entry.source as { readonly connectionKey: string; readonly serverToolName: string };
    if (entry.class === "read" && mcpReadFloorAllows(conn.serverToolName)) return null;
    return { id: `mcp:${conn.connectionKey}`, label: `MCP server '${conn.connectionKey}'` };
  }

  if (entry?.class === "read" || entry?.class === "meta") return null;

  if (entry?.source?.kind === "pack") {
    const pack = entry.source as { readonly pluginName: string };
    return { id: `plugin:${pack.pluginName}`, label: `plugin '${pack.pluginName}'` };
  }

  return LOCAL_LANE;
}

export function laneTaintedError(name: string, prior: TaintedLane): Error {
  return new Error(
    `${name} was not executed: an earlier call on the ${prior.label} lane (${prior.tool}) failed, so subsequent mutations on this lane are skipped to avoid unpredictable state.`,
  );
}

function normalizeSegments(value: string): string[] {
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return parts;
}

function pathScope(
  laneId: string,
  rawPath: string | null,
  facts: LaneClaimFacts,
): { readonly scope: readonly string[]; readonly unanchored: boolean } {
  if (rawPath == null || rawPath.trim() === "" || rawPath.startsWith("~")) {
    return { scope: [laneId], unanchored: false };
  }
  const candidate =
    facts.resolvePath?.(rawPath) ??
    (rawPath.startsWith("/")
      ? rawPath
      : facts.root != null && facts.root.trim() !== ""
        ? `${facts.root}/${rawPath}`
        : rawPath);
  if (candidate.trim() === "") return { scope: [laneId], unanchored: false };
  const parts = normalizeSegments(candidate);
  if (parts.length === 0) return { scope: [laneId], unanchored: false };
  return { scope: [laneId, ...parts], unanchored: !candidate.startsWith("/") };
}

/**
 * Compute the scheduling & tainting claim for a job, or `null` when it runs
 * freely without lane coordination (completed, cancelled, comms, web, side
 * channels, declarative round tools, read-only shell, read/meta plugins).
 */
export function laneClaimOf(job: Job, facts: LaneClaimFacts): LaneClaim | null {
  if (job.completed || job.cancelled) return null;
  if (job instanceof MCPToolJob) {
    const key = job.connectionKey.trim();
    if (key === "" || (facts.remoteMcp !== undefined && !facts.remoteMcp(key))) {
      return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
    }
    const readOnly = facts.entryClass(job.name) === "read" && mcpReadFloorAllows(job.serverToolName);
    const lane: EffectLane = { id: `mcp:${key}`, label: `MCP server '${key}'` };
    return { lane, scope: [lane.id], readOnly };
  }
  if (job instanceof ProgrammaticJob) {
    return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
  }
  if (
    job instanceof CallJob ||
    job instanceof AgentCallbackJob ||
    job instanceof AgentMessageJob ||
    job instanceof AgentNotifyJob ||
    job instanceof WebSearchToolJob ||
    job instanceof WebExtractToolJob
  ) {
    return null;
  }
  if (job instanceof SystemToolJob) {
    if (job.isSideChannel || isDeclarativeRoundTool(job.name)) return null;
    const cluster = clusterOf(job.name);
    if (cluster === "read") {
      const { scope, unanchored } = pathScope(LOCAL_LANE.id, fileQuestion(job.name, job.args), facts);
      return { lane: LOCAL_LANE, scope, readOnly: true, ...(unanchored ? { unanchored: true } : {}) };
    }
    if (cluster === "write") {
      const { scope, unanchored } = pathScope(LOCAL_LANE.id, fileQuestion(job.name, job.args), facts);
      return { lane: LOCAL_LANE, scope, readOnly: false, ...(unanchored ? { unanchored: true } : {}) };
    }
    if (cluster === "bash") {
      const command = typeof job.args?.command === "string" ? job.args.command : "";
      return isReadOnlyShellCommand(command) ? null : { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
    }
    const entry = facts.entryOf?.(job.name);
    const cls = entry?.class ?? facts.entryClass(job.name);
    if (cls === "read" || cls === "meta") return null;
    if (entry?.source?.kind === "pack") {
      const pack = entry.source as { readonly pluginName: string };
      const lane: EffectLane = { id: `plugin:${pack.pluginName}`, label: `plugin '${pack.pluginName}'` };
      return { lane, scope: [lane.id], readOnly: false };
    }
    return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
  }
  return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
}

function toCoreLaneKey(claim: LaneClaim): LaneKey {
  if (claim.lane.id.startsWith("mcp:")) return { kind: "mcp", value: claim.lane.id.slice(4) };
  if (claim.lane.id.startsWith("plugin:")) return { kind: "plugin", value: claim.lane.id.slice(7) };
  if (claim.scope.length <= 1) return { kind: "local_root" };
  const segments = claim.scope.slice(1);
  return { kind: "local_path", value: claim.unanchored ? segments : ["/", ...segments] };
}

function toCoreLaneInput(claim: LaneClaim, tool = ""): LanePlanInput {
  return {
    tool,
    lane: toCoreLaneKey(claim),
    access: claim.readOnly ? "read" : "mutate",
  };
}

/** Whether two lane claims conflict and must serialize. */
export function lanesOverlap(a: LaneClaim, b: LaneClaim): boolean {
  const planned = planRoundLanes([toCoreLaneInput(a), toCoreLaneInput(b)]);
  const second = planned[1];
  return second?.decision === "run" && second.deps.length > 0;
}

/**
 * In-memory promise-pipelined dependency & taint tracker for one round batch.
 * Never persists DAG edges onto the document graph.
 */
export class LaneScheduler {
  readonly #active: Array<{ readonly claim: LaneClaim; readonly settled: Promise<void> }> = [];
  readonly #tainted = new Map<string, TaintedLane>();
  readonly #taintListeners = new Map<string, Set<(prior: TaintedLane) => void>>();

  /** Register `claim` and return promises of earlier active overlapping calls. */
  acquire(claim: LaneClaim | null, settled: Promise<void>): Promise<void>[] {
    if (claim === null) return [];
    const planned = planRoundLanes([
      ...this.#active.map((active) => toCoreLaneInput(active.claim)),
      toCoreLaneInput(claim),
    ]);
    const decision = planned.at(-1);
    const deps =
      decision?.decision === "run" ? decision.deps.map((index) => this.#active[index]!.settled) : [];
    const entry = { claim, settled };
    this.#active.push(entry);
    void settled.finally(() => {
      const idx = this.#active.indexOf(entry);
      if (idx !== -1) this.#active.splice(idx, 1);
    });
    return deps;
  }

  /** Non-null if `claim` is mutating and its lane is tainted. Reads never return tainted. */
  taintOf(claim: LaneClaim | null): TaintedLane | null {
    if (claim === null || claim.readOnly) return null;
    return this.#tainted.get(claim.lane.id) ?? null;
  }

  /** Record the first failure/deny on a mutating lane and notify waiting mutators. */
  markTainted(claim: LaneClaim | null, toolName: string): void {
    if (claim === null || claim.readOnly) return;
    const laneId = claim.lane.id;
    if (this.#tainted.has(laneId)) return;
    const prior: TaintedLane = { tool: toolName, label: claim.lane.label };
    this.#tainted.set(laneId, prior);
    const listeners = this.#taintListeners.get(laneId);
    if (listeners === undefined) return;
    this.#taintListeners.delete(laneId);
    for (const listener of listeners) listener(prior);
  }

  /** Subscribe to tainting of a mutating claim's lane. No-op for free/read claims. */
  onTaint(claim: LaneClaim | null, listener: (prior: TaintedLane) => void): () => void {
    if (claim === null || claim.readOnly) return () => {};
    const laneId = claim.lane.id;
    const existing = this.#tainted.get(laneId);
    if (existing !== undefined) {
      listener(existing);
      return () => {};
    }
    let set = this.#taintListeners.get(laneId);
    if (set === undefined) {
      set = new Set();
      this.#taintListeners.set(laneId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.#taintListeners.delete(laneId);
    };
  }
}
