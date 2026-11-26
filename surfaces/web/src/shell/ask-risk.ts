/**
 * What an approval is asking, in human terms, and whether Allow should look
 * destructive. The phrases are the hint; the button is the only color.
 */
import { workspacePath } from "@inhuman.tools/harness-model/session";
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

export type AskAct = {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>> | null;
  readonly projectPath: string;
  /** `write_file`: true when the path was already a file. */
  readonly existed?: boolean | null;
};

export type AskRisk = {
  readonly destructive: boolean;
  /** Empty when the ask is ordinary. One short sentence when it is not. */
  readonly phrase: string;
};

const PHRASE = {
  rm: "This deletes files.",
  clean: "This deletes untracked files.",
  mkfs: "This erases a disk.",
  dd: "This overwrites raw bytes.",
  reset: "This discards local changes.",
  push: "This rewrites remote history.",
  chmod: "This changes permissions recursively.",
  sudo: "This runs as root.",
  deleteOut: "This deletes files outside the project.",
  writeOut: "This writes outside the project.",
} as const;

type Phrase = (typeof PHRASE)[keyof typeof PHRASE];

/** Earlier loses to nothing. The first match in a script is not the worst match. */
const RANK: readonly Phrase[] = [
  PHRASE.rm,
  PHRASE.clean,
  PHRASE.mkfs,
  PHRASE.dd,
  PHRASE.reset,
  PHRASE.push,
  PHRASE.chmod,
  PHRASE.sudo,
  PHRASE.deleteOut,
  PHRASE.writeOut,
];

const WRAPPERS = new Set(["sudo", "env", "command", "exec", "nohup", "time", "nice"]);

type Seen = { readonly sudo: boolean; readonly phrases: readonly Phrase[] };

/** The heading: the act, not the tool id. `toolName` is the human label when one exists. */
export function askHeading(act: AskAct, toolName: (name: string) => string = (name) => name): string {
  const verb = verbOf(act.name);
  const file = baseName(actPath(act.args));
  if (verb === "shell") return `Run a command in ${dirName(act.projectPath)}`;
  if (verb === "edit" || (verb === "write" && act.existed === true)) return `Edit ${file}`;
  if (verb === "write") return `Create ${file}`;
  if (verb === "delete") return `Delete ${file}`;
  const name = act.name.trim();
  if (name === "") return "Pending action";
  const label = toolName(name).trim();
  return `Use ${label === "" ? name : label}`;
}

export function askRisk(act: AskAct): AskRisk {
  const phrases: Phrase[] = [];
  const verb = verbOf(act.name);
  if (verb === "shell") {
    const command = stringArg(act.args, "command");
    if (command !== "") {
      const seen = walkScript(command, 0);
      phrases.push(...seen.phrases);
      if (seen.sudo) phrases.push(PHRASE.sudo);
    }
  }
  const path = actPath(act.args);
  if (path !== "" && outsideRoot(act.projectPath, path)) {
    if (verb === "delete") phrases.push(PHRASE.deleteOut);
    if (verb === "write" || verb === "edit") phrases.push(PHRASE.writeOut);
  }
  const phrase = worst(phrases);
  return phrase == null ? { destructive: false, phrase: "" } : { destructive: true, phrase };
}

function worst(phrases: readonly Phrase[]): Phrase | null {
  let best: Phrase | null = null;
  let rank = RANK.length;
  for (const phrase of phrases) {
    const at = RANK.indexOf(phrase);
    if (at !== -1 && at < rank) {
      rank = at;
      best = phrase;
    }
  }
  return best;
}

function verbOf(name: string): "shell" | "edit" | "write" | "delete" | "other" {
  const leaf = (name.split("__").pop() ?? name).trim().toLowerCase();
  if (leaf === "shell") return "shell";
  if (leaf === "edit_file" || leaf === "edit") return "edit";
  if (leaf === "write_file" || leaf === "write") return "write";
  if (leaf === "delete" || leaf === "delete_file" || leaf === "unlink" || leaf === "remove_file") return "delete";
  return "other";
}

function actPath(args: Readonly<Record<string, unknown>> | null): string {
  return stringArg(args, "path") || stringArg(args, "file_path");
}

function stringArg(args: Readonly<Record<string, unknown>> | null, key: string): string {
  const value = args?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function outsideRoot(projectPath: string, raw: string): boolean {
  if (projectPath.trim() === "" || raw.trim() === "") return false;
  const shown = workspacePath(projectPath, raw);
  return shown.startsWith("/") || shown.split("/").includes("..");
}

function baseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (trimmed === "") return "a file";
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const name = cut === -1 ? trimmed : trimmed.slice(cut + 1);
  return name === "" ? "a file" : name;
}

function dirName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (trimmed === "" || trimmed === "." || trimmed === "/" || trimmed === "\\") return "this project";
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const name = cut === -1 ? trimmed : trimmed.slice(cut + 1);
  return name === "" ? "this project" : name;
}

function walkScript(script: string, depth: number): Seen {
  if (depth > 3) return { sudo: false, phrases: [] };
  let sudo = false;
  const phrases: Phrase[] = [];
  const collect = (seen: Seen): void => {
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  };
  const parsed = parse(script);
  for (const statement of parsed.commands) {
    collect(walkNode(statement, depth));
  }
  return { sudo, phrases };
}

function walkNode(node: BashNode, depth: number): Seen {
  let sudo = false;
  const phrases: Phrase[] = [];
  const collect = (seen: Seen): void => {
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  };

  switch (node.type) {
    case "Statement":
      collect(walkNode(node.command, depth));
      for (const redirect of node.redirects) collect(walkRedirect(redirect, depth));
      break;
    case "Command":
      collect(walkCommand(node, depth));
      break;
    case "Pipeline":
    case "AndOr":
      for (const child of node.commands) collect(walkNode(child, depth));
      break;
    case "CompoundList":
      for (const statement of node.commands) collect(walkNode(statement, depth));
      break;
    case "Subshell":
    case "BraceGroup":
      collect(walkNode(node.body, depth));
      break;
    case "If":
      collect(walkNode(node.clause, depth));
      collect(walkNode(node.then, depth));
      if (node.else !== undefined) collect(walkNode(node.else, depth));
      break;
    case "For":
    case "Select":
      for (const item of node.wordlist) collect(walkWord(item, depth));
      collect(walkNode(node.body, depth));
      break;
    case "ArithmeticFor":
      if (node.initialize !== undefined) collect(walkArithmetic(node.initialize, depth));
      if (node.test !== undefined) collect(walkArithmetic(node.test, depth));
      if (node.update !== undefined) collect(walkArithmetic(node.update, depth));
      collect(walkNode(node.body, depth));
      break;
    case "While":
      collect(walkNode(node.clause, depth));
      collect(walkNode(node.body, depth));
      break;
    case "Function":
      collect(walkNode(node.body, depth));
      for (const redirect of node.redirects) collect(walkRedirect(redirect, depth));
      break;
    case "Coproc":
      collect(walkNode(node.body, depth));
      for (const redirect of node.redirects) collect(walkRedirect(redirect, depth));
      break;
    case "Case":
      collect(walkWord(node.word, depth));
      for (const item of node.items) collect(walkNode(item.body, depth));
      break;
    case "TestCommand":
      collect(walkTest(node.expression, depth));
      break;
    case "ArithmeticCommand":
      if (node.expression !== undefined) collect(walkArithmetic(node.expression, depth));
      break;
  }

  return { sudo, phrases };
}

function walkCommand(command: Command, depth: number): Seen {
  let sudo = false;
  const phrases: Phrase[] = [];
  const collect = (seen: Seen): void => {
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  };

  for (const assignment of command.prefix) {
    if (assignment.value !== undefined) collect(walkWord(assignment.value, depth));
    if (assignment.array !== undefined) {
      for (const entry of assignment.array) collect(walkWord(entry, depth));
    }
  }
  if (command.name !== undefined) collect(walkWord(command.name, depth));
  for (const arg of command.suffix) collect(walkWord(arg, depth));
  for (const redirect of command.redirects) collect(walkRedirect(redirect, depth));

  const words = [command.name, ...command.suffix].filter((word): word is Word => word !== undefined);
  if (words.length > 0) {
    collect(
      readCommand(
        words.map((word) => word.value),
        depth,
      ),
    );
  }
  return { sudo, phrases };
}

function walkRedirect(redirect: Redirect, depth: number): Seen {
  let sudo = false;
  const phrases: Phrase[] = [];
  if (redirect.target !== undefined) {
    const seen = walkWord(redirect.target, depth);
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  }
  if (redirect.body !== undefined) {
    const seen = walkWord(redirect.body, depth);
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  }
  return { sudo, phrases };
}

function walkWord(word: Word, depth: number): Seen {
  if (word.parts === undefined) return { sudo: false, phrases: [] };
  let sudo = false;
  const phrases: Phrase[] = [];
  for (const part of word.parts) {
    const seen = walkWordPart(part, depth);
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  }
  return { sudo, phrases };
}

function walkWordPart(part: WordPart | DoubleQuotedChild, depth: number): Seen {
  let sudo = false;
  const phrases: Phrase[] = [];
  const collect = (seen: Seen): void => {
    if (seen.sudo) sudo = true;
    phrases.push(...seen.phrases);
  };

  switch (part.type) {
    case "DoubleQuoted":
    case "LocaleString":
      for (const child of part.parts) collect(walkWordPart(child, depth));
      break;
    case "CommandExpansion":
    case "ProcessSubstitution":
      if (part.script !== undefined) {
        for (const statement of part.script.commands) collect(walkNode(statement, depth));
      }
      break;
    case "ArithmeticExpansion":
      if (part.expression !== undefined) collect(walkArithmetic(part.expression, depth));
      break;
    case "ExtendedGlob":
    case "BraceExpansion":
      if (part.parts !== undefined) {
        for (const child of part.parts) collect(walkWordPart(child, depth));
      }
      break;
    case "ParameterExpansion":
      if (part.operand !== undefined) collect(walkWord(part.operand, depth));
      if (part.slice !== undefined) {
        collect(walkWord(part.slice.offset, depth));
        if (part.slice.length !== undefined) collect(walkWord(part.slice.length, depth));
      }
      if (part.replace !== undefined) {
        collect(walkWord(part.replace.pattern, depth));
        collect(walkWord(part.replace.replacement, depth));
      }
      break;
    case "AnsiCQuoted":
    case "Literal":
    case "SimpleExpansion":
    case "SingleQuoted":
      break;
  }

  return { sudo, phrases };
}

function walkArithmetic(expr: ArithmeticExpression, depth: number): Seen {
  switch (expr.type) {
    case "ArithmeticBinary": {
      const left = walkArithmetic(expr.left, depth);
      const right = walkArithmetic(expr.right, depth);
      return { sudo: left.sudo || right.sudo, phrases: [...left.phrases, ...right.phrases] };
    }
    case "ArithmeticUnary":
      return walkArithmetic(expr.operand, depth);
    case "ArithmeticTernary": {
      const test = walkArithmetic(expr.test, depth);
      const consequent = walkArithmetic(expr.consequent, depth);
      const alternate = walkArithmetic(expr.alternate, depth);
      return {
        sudo: test.sudo || consequent.sudo || alternate.sudo,
        phrases: [...test.phrases, ...consequent.phrases, ...alternate.phrases],
      };
    }
    case "ArithmeticGroup":
      return walkArithmetic(expr.expression, depth);
    case "ArithmeticCommandExpansion": {
      if (expr.script === undefined) return { sudo: false, phrases: [] };
      let sudo = false;
      const phrases: Phrase[] = [];
      for (const statement of expr.script.commands) {
        const seen = walkNode(statement, depth);
        if (seen.sudo) sudo = true;
        phrases.push(...seen.phrases);
      }
      return { sudo, phrases };
    }
    case "ArithmeticWord":
      return { sudo: false, phrases: [] };
  }
}

function walkTest(expr: TestExpression, depth: number): Seen {
  switch (expr.type) {
    case "TestUnary":
      return walkWord(expr.operand, depth);
    case "TestBinary": {
      const left = walkWord(expr.left, depth);
      const right = walkWord(expr.right, depth);
      return { sudo: left.sudo || right.sudo, phrases: [...left.phrases, ...right.phrases] };
    }
    case "TestLogical": {
      const left = walkTest(expr.left, depth);
      const right = walkTest(expr.right, depth);
      return { sudo: left.sudo || right.sudo, phrases: [...left.phrases, ...right.phrases] };
    }
    case "TestNot":
      return walkTest(expr.operand, depth);
    case "TestGroup":
      return walkTest(expr.expression, depth);
  }
}

/** Index access is typed as `string` here, so the length check is what makes absence visible. */
function tokenAt(tokens: readonly string[], index: number): string | undefined {
  return index < tokens.length ? tokens[index] : undefined;
}

function readCommand(tokens: readonly string[], depth: number): Seen {
  let sudo = false;
  const phrases: Phrase[] = [];
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i] ?? "";
    const word = commandName(raw);
    if (WRAPPERS.has(word)) {
      if (word === "sudo") sudo = true;
      i += 1;
      switch (word) {
        case "sudo":
          i = skipFlags(tokens, i, new Set(["-u", "-g", "-C", "--user", "--group"]));
          break;
        case "nice":
          i = skipFlags(tokens, i, new Set(["-n", "--adjustment"]));
          break;
        case "env":
          i = skipFlags(tokens, i, new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]));
          while (i < tokens.length && /^[a-z_]\w*=/i.test(tokens[i] ?? "")) i += 1;
          break;
        default:
          i = skipFlags(tokens, i, new Set());
          break;
      }
      continue;
    }
    const args = tokens.slice(i + 1);
    phrases.push(...phrasesFor(word, args));
    if (word === "bash" || word === "sh" || word === "zsh" || word === "dash") {
      const script = nestedShellScript(args);
      if (script !== undefined) {
        const nested = walkScript(script, depth + 1);
        if (nested.sudo) sudo = true;
        phrases.push(...nested.phrases);
      }
    }
    break;
  }
  return { sudo, phrases };
}

function nestedShellScript(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--" || !arg.startsWith("-")) return undefined;
    if (arg === "-c" || (!arg.startsWith("--") && arg.endsWith("c"))) {
      return tokenAt(args, index + 1);
    }
  }
  return undefined;
}

/** Flags that take a value consume the next token. `--` ends the flags. */
function skipFlags(tokens: readonly string[], start: number, valued: ReadonlySet<string>): number {
  let i = start;
  while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
    const flag = tokens[i] ?? "";
    i += 1;
    if (flag === "--") break;
    if (valued.has(flag)) i += 1;
  }
  return i;
}

function phrasesFor(word: string, args: readonly string[]): readonly Phrase[] {
  const flags = flagArgs(args);
  const found: Phrase[] = [];
  if (word === "rm" && flags.some((arg) => arg === "--recursive" || shortFlag(arg, "r") || shortFlag(arg, "R"))) {
    found.push(PHRASE.rm);
  }
  if (word === "dd") found.push(PHRASE.dd);
  if (word === "mkfs" || word.startsWith("mkfs.")) found.push(PHRASE.mkfs);
  if (word === "chmod" && flags.some((arg) => arg === "--recursive" || shortFlag(arg, "R"))) found.push(PHRASE.chmod);
  if (word === "git") {
    const sub = gitSub(flags);
    if (sub?.name === "push" && sub.rest.some((arg) => arg === "--force" || shortFlag(arg, "f"))) {
      found.push(PHRASE.push);
    }
    if (sub?.name === "reset" && sub.rest.includes("--hard")) found.push(PHRASE.reset);
    if (sub?.name === "clean" && sub.rest.some((arg) => arg === "--force" || shortFlag(arg, "f"))) {
      found.push(PHRASE.clean);
    }
  }
  return found;
}

function gitSub(args: readonly string[]): { readonly name: string; readonly rest: readonly string[] } | null {
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) {
    const flag = args[i] ?? "";
    i += 1;
    if (flag === "--") break;
    if (flag === "-c" || flag === "-C" || flag === "--git-dir" || flag === "--work-tree" || flag === "--namespace") {
      i += 1;
    }
  }
  const name = tokenAt(args, i);
  if (name === undefined || name.startsWith("-")) return null;
  return { name, rest: args.slice(i + 1) };
}

function flagArgs(args: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
}

function shortFlag(arg: string, letter: string): boolean {
  return arg.startsWith("-") && !arg.startsWith("--") && arg.includes(letter);
}

function commandName(token: string): string {
  const cut = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return (cut === -1 ? token : token.slice(cut + 1)).toLowerCase();
}
