/**
 * A `scheme_repl` whose statements are only host calls is a batch of those
 * calls. The tape shows the calls. Any other statement keeps the batch row,
 * because that row is where the program's own result is read.
 *
 * Statement boundaries match the runner's top-level splice (`begin`, `list`,
 * and `[]`). A `let` or `define` around a call is still one statement and
 * stays in the batch.
 */
import { initArrivalWasm, isArrivalWasmReady, parseSync, type SchemeValue } from "@here.build/arrival";
import { ANil, APair, ASymbol, AVector } from "@here.build/arrival/reflect-internals";
import {
  CONTEXT_NEED_TOOL_NAME,
  SCHEME_REPL_TOOL_NAME,
  UPDATE_METADATA_TOOL_NAME,
  type ProgrammaticJob,
} from "@inhuman.tools/harness-model";
import { observable, runInAction } from "mobx";

/** Keep the program until at least one visible call exists and the async reader settles. */
export function schemeProgramUnwrap(program: ProgrammaticJob, visibleCalls: number): boolean {
  return (
    program.toolName === SCHEME_REPL_TOOL_NAME &&
    visibleCalls > 0 &&
    schemeHostCallsOnly(
      program.expr,
      new Set([
        ...program.toolCalls.map((tool) => tool.name),
        ...program.declaredFacts.map((fact) =>
          fact.type === "metadata-updated" ? UPDATE_METADATA_TOOL_NAME : CONTEXT_NEED_TOOL_NAME,
        ),
      ]),
    )
  );
}

/**
 * Scheme symbols that mint a tape cell under a different job name, plus the
 * builtin host calls. A pack tool is known when its wire name was admitted:
 * that name is not in this set.
 */
const HOST_SYMBOLS = new Set([
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "fff_search",
  "write_file",
  "edit_file",
  "shell",
  "web_search",
  "web_extract",
  "mcp/call",
  "tool/describe",
  "connection/models",
  "update_metadata",
  "context_need",
  "context_recall",
  "bot/send",
  "bot/ask",
  "agent/call",
  "agent/ask",
  "agent/continue",
  "agent/log",
  "agent/message",
  "agent/void",
  "agent/notify",
]);

const SIDE_CHANNEL_SYMBOLS = new Set(["tool/describe", "connection/models"]);

/** True when a program consists solely of schema/model introspection calls with no admitted tool jobs. */
export function schemeSideChannelOnly(expr: string): boolean {
  const hit = headsOf.get(expr);
  if (hit === undefined) {
    void schemeExprReady(expr);
    return false;
  }
  if (hit === "error" || hit.length === 0) return false;
  return hit.every((name) => name !== undefined && SIDE_CHANNEL_SYMBOLS.has(name));
}

const headsOf = observable.map<string, readonly (string | undefined)[] | "error">([], { deep: false });
const pending = new Map<string, Promise<void>>();

export function schemeExprSettled(expr: string): boolean {
  return headsOf.has(expr);
}

export function schemeExprReady(expr: string): Promise<void> {
  if (headsOf.has(expr)) return Promise.resolve();
  const inflight = pending.get(expr);
  if (inflight !== undefined) return inflight;
  const promise = settle(expr).finally(() => {
    pending.delete(expr);
  });
  pending.set(expr, promise);
  return promise;
}

async function settle(expr: string): Promise<void> {
  if (!isArrivalWasmReady()) {
    try {
      await initArrivalWasm();
    } catch {
      // Isolated non-WASM environment: fall back below.
    }
  } else {
    await Promise.resolve();
  }
  const heads = parseTopLevelHeads(expr);
  runInAction(() => {
    headsOf.set(expr, heads ?? "error");
  });
}

export function schemeHostCallsOnly(expr: string, admitted: ReadonlySet<string>): boolean {
  const hit = headsOf.get(expr);
  if (hit === undefined) {
    void schemeExprReady(expr);
    return false;
  }
  if (hit === "error" || hit.length === 0) return false;
  return hit.every((name) => name !== undefined && (HOST_SYMBOLS.has(name) || admitted.has(name)));
}

function parseTopLevelHeads(expr: string): readonly (string | undefined)[] | null {
  if (isArrivalWasmReady()) {
    return parseTopLevelHeadsViaArrival(expr);
  }
  // On Node >= 22, parseSync auto-initializes WASM synchronously even if initArrivalWasm was skipped.
  try {
    const forms = parseSync(expr);
    return extractArrivalHeads(forms);
  } catch {
    if (isArrivalWasmReady()) return null;
    return parseTopLevelHeadsFallback(expr);
  }
}

function parseTopLevelHeadsViaArrival(expr: string): readonly (string | undefined)[] | null {
  try {
    return extractArrivalHeads(parseSync(expr));
  } catch {
    return null;
  }
}

function extractArrivalHeads(forms: readonly SchemeValue[]): readonly (string | undefined)[] {
  const statements: SchemeValue[] = [];
  const visit = (form: SchemeValue): void => {
    if (form instanceof AVector && form.evalElements) {
      for (const inner of form.__vector__) visit(inner);
      return;
    }
    const items = properListItems(form);
    if (items !== null && items.length > 0) {
      const head = plainSymbolName(items[0]!);
      if (head === "begin" || head === "list") {
        for (const inner of items.slice(1)) visit(inner);
        return;
      }
    }
    statements.push(form);
  };
  for (const form of forms) visit(form);
  return statements.map((form) => {
    const items = properListItems(form);
    if (items === null || items.length === 0) return undefined;
    return plainSymbolName(items[0]!);
  });
}

function properListItems(form: SchemeValue): readonly SchemeValue[] | null {
  if (!(form instanceof APair)) return null;
  const items: SchemeValue[] = [];
  let cur: SchemeValue = form;
  while (cur instanceof APair) {
    items.push(cur.car);
    cur = cur.cdr;
  }
  return cur instanceof ANil ? items : null;
}

function plainSymbolName(value: SchemeValue): string | undefined {
  if (!(value instanceof ASymbol)) return undefined;
  const name = value.__name__;
  if (typeof name !== "string") return undefined;
  if (name.startsWith(":") || name.startsWith("#")) return undefined;
  return name;
}

/** Minimal fallback used only when Arrival WASM cannot initialize in an isolated non-WASM test host. */
type FallbackSExpr =
  | { readonly kind: "string" }
  | { readonly kind: "atom"; readonly text: string }
  | { readonly kind: "quote" }
  | { readonly kind: "list"; readonly items: readonly FallbackSExpr[]; readonly bracket: "(" | "[" | "{" };

function parseTopLevelHeadsFallback(input: string): readonly (string | undefined)[] | null {
  let pos = 0;
  const len = input.length;

  function skipWs(): void {
    while (pos < len) {
      const ch = input[pos]!;
      if (ch === ";") {
        while (pos < len && input[pos] !== "\n") pos++;
      } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        pos++;
      } else {
        break;
      }
    }
  }

  function readOne(): FallbackSExpr | null {
    skipWs();
    if (pos >= len) return null;
    const ch = input[pos]!;
    if (ch === ")" || ch === "]" || ch === "}") return null;
    if (ch === "(" || ch === "[" || ch === "{") {
      const open = ch;
      const close = open === "(" ? ")" : open === "[" ? "]" : "}";
      pos++;
      const items: FallbackSExpr[] = [];
      for (;;) {
        skipWs();
        if (pos >= len) return null;
        if (input[pos] === close) {
          pos++;
          return { kind: "list", items, bracket: open };
        }
        if (input[pos] === ")" || input[pos] === "]" || input[pos] === "}") return null;
        const item = readOne();
        if (item === null) return null;
        items.push(item);
      }
    }
    if (ch === "'" || ch === "`" || ch === ",") {
      pos++;
      if (ch === "," && pos < len && input[pos] === "@") pos++;
      return readOne() === null ? null : { kind: "quote" };
    }
    if (ch === '"') {
      pos++;
      while (pos < len) {
        const c = input[pos]!;
        if (c === '"') {
          pos++;
          return { kind: "string" };
        }
        if (c === "\\") {
          pos++;
          if (pos >= len) return null;
        }
        pos++;
      }
      return null;
    }
    const start = pos;
    while (pos < len) {
      const c = input[pos]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r" ||
        c === "(" ||
        c === ")" ||
        c === "[" ||
        c === "]" ||
        c === "{" ||
        c === "}" ||
        c === '"' ||
        c === ";"
      ) {
        break;
      }
      pos++;
    }
    const text = input.slice(start, pos);
    return text === "" ? null : { kind: "atom", text };
  }

  const forms: FallbackSExpr[] = [];
  for (;;) {
    skipWs();
    if (pos >= len) break;
    const item = readOne();
    if (item === null) return null;
    forms.push(item);
  }

  const hasDot = (items: readonly FallbackSExpr[]): boolean =>
    items.some((item) => item.kind === "atom" && item.text === ".");
  const statements: FallbackSExpr[] = [];
  const visit = (form: FallbackSExpr): void => {
    if (form.kind === "list" && !hasDot(form.items)) {
      if (form.bracket === "[") {
        for (const inner of form.items) visit(inner);
        return;
      }
      if (form.bracket === "(" && form.items.length > 0) {
        const head = form.items[0]!;
        if (head.kind === "atom" && (head.text === "begin" || head.text === "list")) {
          for (const inner of form.items.slice(1)) visit(inner);
          return;
        }
      }
    }
    statements.push(form);
  };
  for (const form of forms) visit(form);
  return statements.map((form) => {
    if (form.kind !== "list" || form.bracket !== "(" || form.items.length === 0 || hasDot(form.items)) {
      return undefined;
    }
    const head = form.items[0]!;
    if (head.kind !== "atom") return undefined;
    if (head.text.startsWith("#") || head.text.startsWith(":") || /^-?\d+(?:\.\d+)?$/.test(head.text)) {
      return undefined;
    }
    return head.text;
  });
}
