/**
 * Statusline git clock. Branch / tip / fetch live in `.git` files; dirty is
 * the worktree and still needs porcelain. Watch the files, then re-run.
 *
 *   HEAD              ref: refs/heads/<branch>  |  raw oid (detached)
 *   refs/heads/*      tip of that branch
 *   packed-refs       packed tips
 *   FETCH_HEAD        last fetch
 *   refs/remotes/*    tracking tips (ahead/behind vs HEAD)
 *   index             staged (not index.lock)
 *   COMMIT_EDITMSG    a commit just landed
 *   config            upstream
 *   ORIG_HEAD / MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD
 *   rebase-merge/msgnum, rebase-apply/next, BISECT_LOG   operation progress
 *
 * `.git` may be a `gitdir:` file (linked worktree). `commondir` is the shared
 * repo. Ignore `objects/`, `*.lock`, watchman cookies — status must not loop.
 */
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";

import { gitDirOf } from "@inhuman.tools/project-instructions";
import {
  parse,
  type ArithmeticExpression,
  type Command,
  type DoubleQuotedChild,
  type Node as BashNode,
  type Redirect,
  type TestExpression,
  type Word,
  type WordPart,
} from "unbash";

const GIT_EXE = /(?:^|[\\/])git(?:\.exe)?$/i;
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set(["timeout", "time", "env", "nice", "nohup", "ionice", "command", "exec", "sudo"]);

const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string", "--argv0"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "-h", "-p", "-r", "-t", "-T", "-U", "--other-user"]),
  exec: new Set(["-a"]),
};

export function gitCommonDir(gitDir: string): string {
  try {
    const raw = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (raw !== "") return resolve(gitDir, raw);
  } catch {
    /* main worktree has no commondir */
  }
  return gitDir;
}

const TOP = [
  "HEAD",
  "index",
  "packed-refs",
  "FETCH_HEAD",
  "COMMIT_EDITMSG",
  "config",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
] as const;

const NESTED = ["rebase-merge/msgnum", "rebase-apply/next"] as const;

export function gitWatchPaths(root: string): string[] {
  const gitDir = gitDirOf(root);
  if (gitDir == null) return [];
  const dirs = new Set([gitDir, gitCommonDir(gitDir)]);
  const paths: string[] = [];
  for (const dir of dirs) {
    for (const name of TOP) paths.push(join(dir, name));
    for (const name of NESTED) paths.push(join(dir, name));
    paths.push(join(dir, "refs", "heads"), join(dir, "refs", "remotes"));
  }
  return paths;
}

export function isGitShellCommand(command: string): boolean {
  return hasGitCommand(command, 0);
}

function hasGitCommand(command: string, depth: number): boolean {
  if (depth > 2) return false;
  const parsed = parse(command);
  return parsed.commands.some((statement) => nodeHasGit(statement, depth));
}

function nodeHasGit(node: BashNode, depth: number): boolean {
  switch (node.type) {
    case "Statement":
      return nodeHasGit(node.command, depth) || node.redirects.some((redirect) => redirectHasGit(redirect, depth));
    case "Command":
      return commandHasGit(node, depth);
    case "Pipeline":
    case "AndOr":
      return node.commands.some((child) => nodeHasGit(child, depth));
    case "CompoundList":
      return node.commands.some((child) => nodeHasGit(child, depth));
    case "Subshell":
    case "BraceGroup":
      return nodeHasGit(node.body, depth);
    case "If":
      return (
        nodeHasGit(node.clause, depth) ||
        nodeHasGit(node.then, depth) ||
        (node.else !== undefined && nodeHasGit(node.else, depth))
      );
    case "For":
    case "Select":
      return node.wordlist.some((word) => wordHasGit(word, depth)) || nodeHasGit(node.body, depth);
    case "ArithmeticFor":
      return (
        (node.initialize !== undefined && arithmeticHasGit(node.initialize, depth)) ||
        (node.test !== undefined && arithmeticHasGit(node.test, depth)) ||
        (node.update !== undefined && arithmeticHasGit(node.update, depth)) ||
        nodeHasGit(node.body, depth)
      );
    case "While":
      return nodeHasGit(node.clause, depth) || nodeHasGit(node.body, depth);
    case "Function":
    case "Coproc":
      return nodeHasGit(node.body, depth) || node.redirects.some((redirect) => redirectHasGit(redirect, depth));
    case "Case":
      return wordHasGit(node.word, depth) || node.items.some((item) => nodeHasGit(item.body, depth));
    case "TestCommand":
      return testHasGit(node.expression, depth);
    case "ArithmeticCommand":
      return node.expression !== undefined && arithmeticHasGit(node.expression, depth);
  }
}

function commandHasGit(command: Command, depth: number): boolean {
  for (const assignment of command.prefix) {
    if (assignment.value !== undefined && wordHasGit(assignment.value, depth)) return true;
    if (assignment.array !== undefined && assignment.array.some((entry) => wordHasGit(entry, depth))) return true;
  }
  if (command.name !== undefined && wordHasGit(command.name, depth)) return true;
  if (command.suffix.some((arg) => wordHasGit(arg, depth))) return true;
  if (command.redirects.some((redirect) => redirectHasGit(redirect, depth))) return true;

  const tokens = [command.name, ...command.suffix]
    .filter((word): word is Word => word !== undefined)
    .map((word) => word.value);
  return tokensHaveGit(tokens, depth);
}

function tokensHaveGit(tokens: readonly string[], depth: number): boolean {
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i] ?? "";
    const base = baseCommandName(raw);
    if (GIT_EXE.test(raw)) return true;
    if (WRAPPERS.has(base)) {
      i += 1;
      i = skipWrapperFlags(tokens, i, WRAPPER_VALUE_FLAGS[base]);
      if (base === "timeout" && i < tokens.length && !tokens[i]!.startsWith("-")) i += 1;
      if (base === "env") {
        while (i < tokens.length && /^[a-z_]\w*=/i.test(tokens[i] ?? "")) i += 1;
      }
      continue;
    }
    if (SHELL_NAMES.has(base)) {
      const script = inlineShellScript(tokens.slice(i + 1));
      if (script !== undefined && hasGitCommand(script, depth + 1)) return true;
    }
    break;
  }
  return false;
}

function baseCommandName(raw: string): string {
  return raw.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
}

function skipWrapperFlags(tokens: readonly string[], start: number, valued: ReadonlySet<string> | undefined): number {
  let i = start;
  while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
    const flag = tokens[i] ?? "";
    i += 1;
    if (flag === "--") break;
    if (!flag.includes("=") && valued?.has(flag) && i < tokens.length) i += 1;
  }
  return i;
}

function inlineShellScript(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--" || !arg.startsWith("-")) return undefined;
    if (arg === "-c" || (!arg.startsWith("--") && arg.endsWith("c"))) {
      return args[i + 1];
    }
  }
  return undefined;
}

function redirectHasGit(redirect: Redirect, depth: number): boolean {
  if (redirect.target !== undefined && wordHasGit(redirect.target, depth)) return true;
  if (redirect.body !== undefined && wordHasGit(redirect.body, depth)) return true;
  return false;
}

function wordHasGit(word: Word, depth: number): boolean {
  if (word.parts === undefined) return false;
  return word.parts.some((part) => wordPartHasGit(part, depth));
}

function wordPartHasGit(part: WordPart | DoubleQuotedChild, depth: number): boolean {
  switch (part.type) {
    case "DoubleQuoted":
    case "LocaleString":
      return part.parts.some((child) => wordPartHasGit(child, depth));
    case "CommandExpansion":
    case "ProcessSubstitution":
      return part.script !== undefined && part.script.commands.some((statement) => nodeHasGit(statement, depth));
    case "ArithmeticExpansion":
      return part.expression !== undefined && arithmeticHasGit(part.expression, depth);
    case "ExtendedGlob":
    case "BraceExpansion":
      return part.parts !== undefined && part.parts.some((child) => wordPartHasGit(child, depth));
    case "ParameterExpansion":
      return (
        (part.operand !== undefined && wordHasGit(part.operand, depth)) ||
        (part.slice !== undefined &&
          (wordHasGit(part.slice.offset, depth) ||
            (part.slice.length !== undefined && wordHasGit(part.slice.length, depth)))) ||
        (part.replace !== undefined &&
          (wordHasGit(part.replace.pattern, depth) || wordHasGit(part.replace.replacement, depth)))
      );
    case "AnsiCQuoted":
    case "Literal":
    case "SimpleExpansion":
    case "SingleQuoted":
      return false;
  }
}

function arithmeticHasGit(expr: ArithmeticExpression, depth: number): boolean {
  switch (expr.type) {
    case "ArithmeticBinary":
      return arithmeticHasGit(expr.left, depth) || arithmeticHasGit(expr.right, depth);
    case "ArithmeticUnary":
      return arithmeticHasGit(expr.operand, depth);
    case "ArithmeticTernary":
      return (
        arithmeticHasGit(expr.test, depth) ||
        arithmeticHasGit(expr.consequent, depth) ||
        arithmeticHasGit(expr.alternate, depth)
      );
    case "ArithmeticGroup":
      return arithmeticHasGit(expr.expression, depth);
    case "ArithmeticCommandExpansion":
      return expr.script !== undefined && expr.script.commands.some((statement) => nodeHasGit(statement, depth));
    case "ArithmeticWord":
      return false;
  }
}

function testHasGit(expr: TestExpression, depth: number): boolean {
  switch (expr.type) {
    case "TestUnary":
      return wordHasGit(expr.operand, depth);
    case "TestBinary":
      return wordHasGit(expr.left, depth) || wordHasGit(expr.right, depth);
    case "TestLogical":
      return testHasGit(expr.left, depth) || testHasGit(expr.right, depth);
    case "TestNot":
      return testHasGit(expr.operand, depth);
    case "TestGroup":
      return testHasGit(expr.expression, depth);
  }
}

const WATCHED_NAMES = new Set<string>([...TOP, "rebase-merge", "rebase-apply"]);

/**
 * Calls `onChange` (debounced) when the git state of `root` moves. Watches the
 * git directories, not the files: git renames a new `index` / `HEAD` over the
 * old one, and a watch on the file itself goes deaf after the first commit.
 * Returns a stop function. A missing repo or an unwatchable directory is a no-op.
 */
export function watchGit(root: string, onChange: () => void, debounceMs = 120): () => void {
  const gitDir = gitDirOf(root);
  if (gitDir == null) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const fire = (): void => {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped) onChange();
    }, debounceMs);
    timer.unref();
  };
  const watchers = new Map<string, FSWatcher>();
  const add = (dir: string, recursive: boolean, keep: (name: string) => boolean): void => {
    if (stopped || watchers.has(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false, recursive }, (_event, name) => {
        if (name == null || keep(String(name))) fire();
      });
      // A rebase directory is removed when the rebase ends; it may come back.
      watcher.on("error", () => {
        watcher.close();
        watchers.delete(dir);
      });
      watchers.set(dir, watcher);
    } catch {
      // absent or unwatchable: nothing to hear
    }
  };
  const progress = (dir: string): void => {
    add(join(dir, "rebase-merge"), false, (name) => name === "msgnum");
    add(join(dir, "rebase-apply"), false, (name) => name === "next");
  };
  for (const dir of new Set([gitDir, gitCommonDir(gitDir)])) {
    add(dir, false, (name) => {
      if (name === "rebase-merge" || name === "rebase-apply") progress(dir);
      return WATCHED_NAMES.has(name);
    });
    progress(dir);
    add(join(dir, "refs"), true, (name) => !name.endsWith(".lock"));
  }
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
}

export { gitDirOf } from "@inhuman.tools/project-instructions";
