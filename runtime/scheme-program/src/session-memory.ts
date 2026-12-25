/**
 * Session-scoped pure `(define ...)` memory for `scheme_repl`.
 *
 * Stores only top-level source strings for pure definitions (function shorthands,
 * lambda bindings, and literal/quoted datums) so prior helpers survive across
 * `scheme_repl` calls without holding closures across turns or re-executing
 * side-effectful tool calls on preload.
 */
import { tokenize } from "@here.build/arrival/lsp-internals";

export type PersistentBindingsLike = Map<string, string> | SessionReplMemory;

export class SessionReplMemory {
  readonly #bindings = new Map<string, string>();

  get size(): number {
    return this.#bindings.size;
  }

  get(name: string): string | undefined {
    return this.#bindings.get(name);
  }

  has(name: string): boolean {
    return this.#bindings.has(name);
  }

  set(name: string, source: string): void {
    this.#bindings.set(name, source);
  }

  delete(name: string): boolean {
    return this.#bindings.delete(name);
  }

  clear(): void {
    this.#bindings.clear();
  }

  /** Alias for {@link clear} — used on rewind or session dispose. */
  reset(): void {
    this.#bindings.clear();
  }

  entries(): IterableIterator<[string, string]> {
    return this.#bindings.entries();
  }

  snapshot(): ReadonlyArray<readonly [string, string]> {
    return [...this.#bindings.entries()];
  }

  restore(entries: ReadonlyArray<readonly [string, string]>): void {
    this.#bindings.clear();
    for (const [name, source] of entries) {
      this.#bindings.set(name, source);
    }
  }
}

export function readPersistentEntries(store: PersistentBindingsLike): IterableIterator<[string, string]> {
  return store.entries();
}

export function persistentBindingCount(store: PersistentBindingsLike): number {
  return store.size;
}

export function writePersistentBinding(store: PersistentBindingsLike, name: string, source: string): void {
  store.set(name, source);
}

const NUMBER_LITERAL = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$|^[+-]?\d+\/\d+$|^#[bodx][+-]?[0-9a-f]+$/i;
const BOOL_OR_NIL_LITERAL = /^(?:#t|#f|#true|#false|true|false|nil)$/;
const CHAR_LITERAL = /^#\\/;

function isSkippableToken(tok: string): boolean {
  return /^\s+$/.test(tok) || tok.startsWith(";") || tok.startsWith("#|");
}

function isIdentifierToken(tok: string): boolean {
  if (tok === "" || tok === "(" || tok === ")" || tok === "[" || tok === "]" || tok === "{" || tok === "}") {
    return false;
  }
  if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`") || tok.startsWith(",")) return false;
  return true;
}

function isAtomicLiteral(tok: string): boolean {
  if (tok.startsWith('"') && tok.endsWith('"') && tok.length >= 2) return true;
  if (tok.startsWith(":")) return true;
  if (BOOL_OR_NIL_LITERAL.test(tok)) return true;
  if (CHAR_LITERAL.test(tok)) return true;
  if (NUMBER_LITERAL.test(tok)) return true;
  return false;
}

/**
 * Consume one balanced datum starting at `index` in `tokens`, returning the index
 * immediately after it, or `-1` if malformed.
 */
function skipDatum(tokens: readonly string[], index: number): number {
  if (index >= tokens.length) return -1;
  const tok = tokens[index]!;
  if (tok === "'" || tok === "`" || tok === "," || tok === ",@") {
    return skipDatum(tokens, index + 1);
  }
  const closer = tok === "(" ? ")" : tok === "[" ? "]" : tok === "{" ? "}" : undefined;
  if (closer !== undefined) {
    let cursor = index + 1;
    while (cursor < tokens.length && tokens[cursor] !== closer) {
      const next = skipDatum(tokens, cursor);
      if (next < 0) return -1;
      cursor = next;
    }
    return cursor < tokens.length && tokens[cursor] === closer ? cursor + 1 : -1;
  }
  if (tok === ")" || tok === "]" || tok === "}") return -1;
  return index + 1;
}

/**
 * Check whether the expression starting at `index` is guaranteed side-effect-free
 * to evaluate at preload time: literals, quoted datums, lambda expressions, or
 * vector/dict literals composed solely of pure expressions.
 *
 * Returns the index immediately after the expression, or `-1` if not pure.
 */
function parsePureExpr(tokens: readonly string[], index: number): number {
  if (index >= tokens.length) return -1;
  const tok = tokens[index]!;
  if (tok === "'") {
    return skipDatum(tokens, index + 1);
  }
  if (isAtomicLiteral(tok)) {
    return index + 1;
  }
  if (tok === "(") {
    const head = tokens[index + 1];
    if (head === "lambda" || head === "case-lambda" || head === "quote") {
      return skipDatum(tokens, index);
    }
    return -1;
  }
  if (tok === "[" || tok === "{") {
    const closer = tok === "[" ? "]" : "}";
    let cursor = index + 1;
    while (cursor < tokens.length && tokens[cursor] !== closer) {
      const next = parsePureExpr(tokens, cursor);
      if (next < 0) return -1;
      cursor = next;
    }
    return cursor < tokens.length && tokens[cursor] === closer ? cursor + 1 : -1;
  }
  return -1;
}

/**
 * If `form` is a top-level `(define ...)` whose evaluation is guaranteed pure
 * (no side-effectful calls at definition time), return `{ name, source }`.
 * Otherwise return `undefined`.
 */
export function extractPureDefine(form: string): { readonly name: string; readonly source: string } | undefined {
  const tokens = tokenize(form, true)
    .map((entry) => entry.token)
    .filter((tok) => !isSkippableToken(tok));
  if (tokens.length < 4) return undefined;
  if (tokens[0] !== "(" || tokens[1] !== "define" || tokens[tokens.length - 1] !== ")") return undefined;

  // Verify the entire form is a single balanced S-expression.
  if (skipDatum(tokens, 0) !== tokens.length) return undefined;

  const target = tokens[2]!;
  // Case 1: Function shorthand `(define (fn arg ...) body ...)` — constructing a closure is always pure.
  if (target === "(") {
    const fnName = tokens[3];
    if (fnName === undefined || !isIdentifierToken(fnName)) return undefined;
    return { name: fnName, source: form.trim() };
  }

  // Case 2: Value binding `(define name expr)` — persist only when `expr` is pure.
  if (!isIdentifierToken(target)) return undefined;
  const afterRhs = parsePureExpr(tokens, 3);
  if (afterRhs !== tokens.length - 1) return undefined;
  return { name: target, source: form.trim() };
}
