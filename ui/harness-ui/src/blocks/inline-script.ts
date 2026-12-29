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

  const nodes = script.commands.map((statement) => statement.command);
  if (nodes.length === 0) return null;
  const first = nodes[0]!;
  let target: Command | null;
  if (nodes.length >= 2 && isSimpleCd(unwrapSinglePipeline(first))) {
    target = unwrapCommandFromAndOrHead(nodes[1]!);
  } else if (
    first.type === "AndOr" &&
    first.commands.length >= 2 &&
    first.operators[0] === "&&" &&
    isSimpleCd(unwrapSinglePipeline(first.commands[0]!))
  ) {
    target = unwrapCommandFromAndOrHead(first.commands[1]!);
  } else {
    target = unwrapCommandFromAndOrHead(first);
  }
  if (target === null || target.name === undefined) return null;

  let argv0 = target.name.value;
  let args: readonly Word[] = target.suffix;
  for (;;) {
    const base = baseName(argv0).toLowerCase();
    const valuedFlags = WRAPPER_FLAGS[base];
    if (valuedFlags === undefined) break;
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

  const binBase = baseName(argv0);
  let kind: "python" | "javascript" | null = null;
  if (
    binBase === "py" ||
    (binBase.startsWith("python") &&
      (binBase.length === "python".length ||
        binBase
          .slice("python".length)
          .split(".")
          .every((part) => part.length > 0 && [...part].every((ch) => ch >= "0" && ch <= "9"))))
  ) {
    kind = "python";
  } else if (binBase === "node" || binBase === "nodejs") {
    kind = "javascript";
  }
  if (kind === null) return null;

  const heredoc = target.redirects.find(
    (redirect) => (redirect.operator === "<<" || redirect.operator === "<<-") && typeof redirect.content === "string",
  );
  if (heredoc?.content !== undefined) {
    for (const arg of args) {
      const value = arg.value;
      if (!value.startsWith("-") || value.startsWith("-m")) return null;
    }
    const stripTabs = heredoc.operator === "<<-";
    const withoutTrailingNewline = heredoc.content.endsWith("\n") ? heredoc.content.slice(0, -1) : heredoc.content;
    const normalized =
      !stripTabs && !withoutTrailingNewline.includes("\r")
        ? withoutTrailingNewline
        : withoutTrailingNewline
            .split("\n")
            .map((line) => (stripTabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, ""))
            .join("\n");
    return makeScript(kind, normalized);
  }

  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const text = word.value;
    if (text === "-m" || text.startsWith("-m")) return null;
    const next = index + 1 < args.length ? args[index + 1] : undefined;
    let picked: { readonly code: string; readonly word: Word } | null | undefined;
    if (kind === "python") {
      if (text === "-c") picked = next === undefined ? null : { code: next.value, word: next };
      else if (text.startsWith("-c")) picked = { code: text.slice(2), word: { text, value: text, pos: 0, end: 0 } };
    } else if (text === "-e" || text === "--eval") {
      picked = next === undefined ? null : { code: next.value, word: next };
    } else if (text.startsWith("--eval=")) {
      const code = text.slice("--eval=".length);
      picked = { code, word: { text: code, value: code, pos: 0, end: 0 } };
    } else if (text.startsWith("-e")) {
      picked = { code: text.slice(2), word: { text, value: text, pos: 0, end: 0 } };
    }
    if (picked !== undefined) {
      if (picked === null) return null;
      if (
        (picked.word.parts?.some(partHasExpansion) ?? false) ||
        picked.code.includes("$(") ||
        picked.code.includes("`")
      ) {
        return null;
      }
      return makeScript(kind, picked.code);
    }
    if (!text.startsWith("-")) return null;
  }
  return null;
}

function makeScript(kind: "python" | "javascript", source: string): InlineScript {
  return kind === "python"
    ? { lang: "python", label: "Python script", source }
    : { lang: "javascript", label: "NodeJS script", source };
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

function baseName(word: string): string {
  return word.split("/").pop() ?? word;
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
