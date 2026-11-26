import { parse, type Command, type DoubleQuotedChild, type Node as BashNode, type Word, type WordPart } from "unbash";

/** Parsed inline Python or Node.js script embedded inside a shell invocation. */
export interface InlineScript {
  readonly lang: "python" | "javascript";
  readonly label: "Python script" | "NodeJS script";
  readonly source: string;
}

const WRAPPER_FLAGS: Readonly<Record<string, ReadonlySet<string> | undefined>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "--user", "--group", "--host"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
  command: new Set(),
  exec: new Set(["-a"]),
};

/** Extracts an inline Python or Node.js program from a shell command, or returns null. */
export function detectInlineScript(command: string): InlineScript | null {
  const trimmed = command.trim();
  if (trimmed === "") return null;
  const script = parse(trimmed);
  if (script.errors !== undefined && script.errors.length > 0) return null;
  const target = pickTargetCommand(script.commands.map((statement) => statement.command));
  if (target === null) return null;
  const unwrapped = unwrapWrappers(target);
  if (unwrapped === null) return null;
  const kind = kindOf(unwrapped.argv0);
  if (kind === null) return null;

  const heredoc = unwrapped.redirects.find(
    (redirect) => (redirect.operator === "<<" || redirect.operator === "<<-") && typeof redirect.content === "string",
  );
  if (heredoc?.content !== undefined) {
    for (const arg of unwrapped.args) {
      const value = arg.value;
      if (!value.startsWith("-") || value.startsWith("-m")) return null;
    }
    return makeScript(kind, normalizeHeredoc(heredoc.content, heredoc.operator === "<<-"));
  }

  return extractEvalScript(kind, unwrapped.args);
}

function makeScript(kind: "python" | "javascript", source: string): InlineScript {
  return kind === "python"
    ? { lang: "python", label: "Python script", source }
    : { lang: "javascript", label: "NodeJS script", source };
}

function normalizeHeredoc(content: string, stripTabs: boolean): string {
  const withoutTrailingNewline = content.endsWith("\n") ? content.slice(0, -1) : content;
  if (!stripTabs && !withoutTrailingNewline.includes("\r")) return withoutTrailingNewline;
  return withoutTrailingNewline
    .split("\n")
    .map((line) => (stripTabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, ""))
    .join("\n");
}

function pickTargetCommand(nodes: readonly BashNode[]): Command | null {
  if (nodes.length === 0) return null;
  const first = nodes[0]!;
  if (nodes.length >= 2 && isSimpleCd(unwrapSinglePipeline(first))) {
    return unwrapCommandFromAndOrHead(nodes[1]!);
  }
  if (
    first.type === "AndOr" &&
    first.commands.length >= 2 &&
    first.operators[0] === "&&" &&
    isSimpleCd(unwrapSinglePipeline(first.commands[0]!))
  ) {
    return unwrapCommandFromAndOrHead(first.commands[1]!);
  }
  return unwrapCommandFromAndOrHead(first);
}

function unwrapCommandFromAndOrHead(node: BashNode): Command | null {
  if (node.type === "AndOr") {
    return node.commands.length === 0 ? null : unwrapSinglePipeline(node.commands[0]!);
  }
  return unwrapSinglePipeline(node);
}

function unwrapSinglePipeline(node: BashNode): Command | null {
  if (node.type === "Command") return node;
  if (node.type !== "Pipeline") return null;
  if (node.commands.length !== 1 || node.operators.length > 0) return null;
  if (node.negated === true || node.time === true) return null;
  const inner = node.commands[0]!;
  return inner.type === "Command" ? inner : null;
}

function isSimpleCd(command: Command | null): boolean {
  if (command === null || command.prefix.length > 0 || command.redirects.length > 0) return false;
  if (command.name === undefined) return false;
  return baseName(command.name.value) === "cd" && command.suffix.length === 1;
}

function unwrapWrappers(command: Command): {
  readonly argv0: string;
  readonly args: readonly Word[];
  readonly redirects: Command["redirects"];
} | null {
  if (command.name === undefined) return null;
  let argv0 = command.name.value;
  let args = command.suffix;
  for (;;) {
    const base = baseName(argv0).toLowerCase();
    const valuedFlags = WRAPPER_FLAGS[base];
    if (valuedFlags === undefined) {
      return { argv0, args, redirects: command.redirects };
    }
    let index = 0;
    while (index < args.length) {
      const value = args[index]!.value;
      if (value === "--") {
        index += 1;
        break;
      }
      if (value.startsWith("-") && value.length > 1) {
        index += 1;
        if (valuedFlags.has(value) && !value.includes("=")) index += 1;
        continue;
      }
      if (base === "env" && /^[A-Z_]\w*=/i.test(value)) {
        index += 1;
        continue;
      }
      break;
    }
    if (index >= args.length) return null;
    argv0 = args[index]!.value;
    args = args.slice(index + 1);
  }
}

function baseName(word: string): string {
  return word.split("/").pop() ?? word;
}

function isPythonBin(base: string): boolean {
  if (base === "py") return true;
  if (!base.startsWith("python")) return false;
  const rest = base.slice("python".length);
  if (rest === "") return true;
  return rest.split(".").every((part) => part.length > 0 && [...part].every((ch) => ch >= "0" && ch <= "9"));
}

function kindOf(argv0: string): "python" | "javascript" | null {
  const base = baseName(argv0);
  if (isPythonBin(base)) return "python";
  if (base === "node" || base === "nodejs") return "javascript";
  return null;
}

function extractEvalScript(kind: "python" | "javascript", args: readonly Word[]): InlineScript | null {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const text = word.value;
    if (text === "-m" || text.startsWith("-m")) return null;
    const next = index + 1 < args.length ? args[index + 1] : undefined;
    const picked = pickEvalWord(kind, text, next);
    if (picked !== undefined) {
      if (picked === null) return null;
      if (containsShellExpansion(picked.word) || picked.code.includes("$(") || picked.code.includes("`")) return null;
      return makeScript(kind, picked.code);
    }
    if (!text.startsWith("-")) return null;
  }
  return null;
}

function pickEvalWord(
  kind: "python" | "javascript",
  text: string,
  next: Word | undefined,
): { readonly code: string; readonly word: Word } | null | undefined {
  if (kind === "python") {
    if (text === "-c") return next === undefined ? null : { code: next.value, word: next };
    if (text.startsWith("-c")) return { code: text.slice(2), word: { text, value: text, pos: 0, end: 0 } };
    return undefined;
  }
  if (text === "-e" || text === "--eval") return next === undefined ? null : { code: next.value, word: next };
  if (text.startsWith("--eval=")) {
    const code = text.slice("--eval=".length);
    return { code, word: { text: code, value: code, pos: 0, end: 0 } };
  }
  if (text.startsWith("-e")) return { code: text.slice(2), word: { text, value: text, pos: 0, end: 0 } };
  return undefined;
}

function containsShellExpansion(word: Word): boolean {
  return word.parts?.some(partHasExpansion) ?? false;
}

function partHasExpansion(part: WordPart | DoubleQuotedChild): boolean {
  switch (part.type) {
    case "CommandExpansion":
    case "ProcessSubstitution":
    case "ArithmeticExpansion":
      return true;
    case "DoubleQuoted":
    case "LocaleString":
      return part.parts.some(partHasExpansion);
    default:
      return false;
  }
}
