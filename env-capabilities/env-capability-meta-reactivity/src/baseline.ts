/**
 * Host store for one watch bag. Baseline is the last *committed* item list at
 * an access key — identity is applied at observe time, not stored.
 *
 * `resetPeriod` starts a tick (clears pending + done). `commit` / `commitKeys` /
 * `abandon` seal it. A forgotten seal leaves the previous baseline (re-emit),
 * which is abandon. `doneRequested` / `doneChecked` / `doneResult` track
 * whether `meta-reactivity/done-condition` ran this tick and what it requested.
 *
 * `toJSON` / `restore` preserve Arrival container types (`ADict`, `APair`,
 * `AVector`, `ASymbol`, `AExact`, `AInexact`, `ABool`, `AString`, `ANil`)
 * distinctly from borrowed JS objects (`AJSObject`), because `ADict` equality
 * returns false against `AJSObject`.
 */
import { jsToScheme, toJS, type CallCtx, type SchemeValue } from "@here.build/arrival";
import {
  ABool,
  ADict,
  AExact,
  AInexact,
  ANil,
  APair,
  AString,
  ASymbol,
  AValue,
  AVector,
  nil,
  schemeFalse,
  schemeTrue,
} from "@here.build/arrival/reflect-internals";
import { z } from "zod";

type EncodedSchemeValue =
  | { readonly __t: "nil" }
  | { readonly __t: "bool"; readonly value: boolean }
  | { readonly __t: "exact"; readonly num: number; readonly denom: number }
  | { readonly __t: "inexact"; readonly real: number | string }
  | { readonly __t: "str"; readonly value: string }
  | { readonly __t: "sym"; readonly name: string }
  | { readonly __t: "list"; readonly items: readonly EncodedSchemeValue[] }
  | { readonly __t: "pair"; readonly items: readonly EncodedSchemeValue[]; readonly tail: EncodedSchemeValue }
  | { readonly __t: "vec"; readonly items: readonly EncodedSchemeValue[] }
  | { readonly __t: "dict"; readonly entries: ReadonlyArray<readonly [string, EncodedSchemeValue]> }
  | { readonly __t: "js"; readonly value: unknown };

const encodedSchemeValueSchema: z.ZodType<EncodedSchemeValue> = z.lazy(() =>
  z.discriminatedUnion("__t", [
    z.object({ __t: z.literal("nil") }),
    z.object({ __t: z.literal("bool"), value: z.boolean() }),
    z.object({ __t: z.literal("exact"), num: z.number(), denom: z.number() }),
    z.object({ __t: z.literal("inexact"), real: z.union([z.number(), z.string()]) }),
    z.object({ __t: z.literal("str"), value: z.string() }),
    z.object({ __t: z.literal("sym"), name: z.string() }),
    z.object({ __t: z.literal("list"), items: z.array(encodedSchemeValueSchema) }),
    z.object({
      __t: z.literal("pair"),
      items: z.array(encodedSchemeValueSchema),
      tail: encodedSchemeValueSchema,
    }),
    z.object({ __t: z.literal("vec"), items: z.array(encodedSchemeValueSchema) }),
    z.object({
      __t: z.literal("dict"),
      entries: z.array(z.tuple([z.string(), encodedSchemeValueSchema])),
    }),
    z.object({ __t: z.literal("js"), value: z.unknown() }),
  ]),
);

const baselineSnapshotSchema = z.object({
  v: z.literal(1),
  baselines: z.record(z.string(), z.array(encodedSchemeValueSchema)),
});

function plainJsonData(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => plainJsonData(item, seen));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const field = (value as Record<string, unknown>)[key];
    if (field === undefined) continue;
    out[key] = plainJsonData(field, seen);
  }
  return out;
}

function encodeSchemeValue(value: unknown): EncodedSchemeValue {
  if (value instanceof ANil) return { __t: "nil" };
  if (value instanceof ABool) return { __t: "bool", value: value.value };
  if (value instanceof AExact) return { __t: "exact", num: value.num, denom: value.denom };
  if (value instanceof AInexact) {
    return { __t: "inexact", real: Number.isFinite(value.real) ? value.real : String(value.real) };
  }
  if (value instanceof AString) return { __t: "str", value: value.__string__ };
  if (value instanceof ASymbol) return { __t: "sym", name: value.literal() };
  if (value instanceof AVector) return { __t: "vec", items: value.__vector__.map(encodeSchemeValue) };
  if (value instanceof APair) {
    const items: EncodedSchemeValue[] = [];
    let cursor: unknown = value;
    while (cursor instanceof APair) {
      items.push(encodeSchemeValue(cursor.car));
      cursor = cursor.cdr;
    }
    if (cursor instanceof ANil || cursor == null) return { __t: "list", items };
    return { __t: "pair", items, tail: encodeSchemeValue(cursor) };
  }
  if (value instanceof ADict) {
    const entries: Array<readonly [string, EncodedSchemeValue]> = [];
    for (const key of value.keys()) {
      const entry = value.get(key);
      if (typeof entry === "object" && "then" in entry) continue;
      entries.push([key, encodeSchemeValue(entry)]);
    }
    return { __t: "dict", entries };
  }
  const unwrapped = value instanceof AValue ? toJS(value as SchemeValue) : value;
  return { __t: "js", value: plainJsonData(unwrapped) };
}

function decodeSchemeValue(runCtx: CallCtx["runCtx"], encoded: EncodedSchemeValue): SchemeValue {
  switch (encoded.__t) {
    case "nil":
      return nil;
    case "bool":
      return encoded.value ? schemeTrue : schemeFalse;
    case "exact":
      return new AExact(encoded.num, encoded.denom);
    case "inexact":
      return new AInexact(typeof encoded.real === "number" ? encoded.real : Number(encoded.real));
    case "str":
      return new AString(encoded.value);
    case "sym":
      return new ASymbol(encoded.name);
    case "vec":
      return new AVector(encoded.items.map((item) => decodeSchemeValue(runCtx, item)));
    case "list": {
      if (encoded.items.length === 0) return nil;
      return APair.fromArray(
        runCtx,
        encoded.items.map((item) => decodeSchemeValue(runCtx, item)),
        false,
      );
    }
    case "pair": {
      let acc = decodeSchemeValue(runCtx, encoded.tail);
      for (let i = encoded.items.length - 1; i >= 0; i -= 1) {
        acc = new APair(decodeSchemeValue(runCtx, encoded.items[i]!), acc);
      }
      return acc;
    }
    case "dict":
      return new ADict(
        encoded.entries.map(([key, val]) => [new AString(key), decodeSchemeValue(runCtx, val)] as const),
      );
    case "js":
      return jsToScheme(runCtx, encoded.value);
  }
}

export class WatchBaseline {
  readonly #baselines = new Map<string, readonly SchemeValue[]>();
  readonly #rawBaselines = new Map<string, readonly EncodedSchemeValue[]>();
  readonly #pending = new Map<string, readonly SchemeValue[]>();
  #done = false;
  #doneChecked = false;
  #doneResult: SchemeValue | undefined;

  peek(key: string, runCtx?: CallCtx["runCtx"]): readonly SchemeValue[] | undefined {
    const live = this.#baselines.get(key);
    if (live !== undefined) return live;
    const raw = this.#rawBaselines.get(key);
    if (raw === undefined || runCtx === undefined) return undefined;
    const decoded = raw.map((item) => decodeSchemeValue(runCtx, item));
    this.#baselines.set(key, decoded);
    this.#rawBaselines.delete(key);
    return decoded;
  }

  observe(key: string, items: readonly SchemeValue[]): void {
    this.#pending.set(key, items);
  }

  resetPeriod(): void {
    this.#pending.clear();
    this.#done = false;
    this.#doneChecked = false;
    this.#doneResult = undefined;
  }

  commit(): void {
    for (const [key, items] of this.#pending) {
      this.#baselines.set(key, items);
      this.#rawBaselines.delete(key);
    }
    this.#pending.clear();
  }

  commitKeys(keys: readonly string[]): void {
    for (const key of keys) {
      const items = this.#pending.get(key);
      if (items !== undefined) {
        this.#baselines.set(key, items);
        this.#rawBaselines.delete(key);
      }
    }
    this.#pending.clear();
  }

  abandon(): void {
    this.#pending.clear();
  }

  get doneRequested(): boolean {
    return this.#done;
  }

  get doneChecked(): boolean {
    return this.#doneChecked;
  }

  get doneResult(): SchemeValue | undefined {
    return this.#doneResult;
  }

  noteDone(holds: boolean, result?: SchemeValue): void {
    this.#doneChecked = true;
    this.#done = holds;
    this.#doneResult = holds ? result : undefined;
  }

  toJSON(): string {
    const baselines: Record<string, EncodedSchemeValue[]> = {};
    for (const [key, items] of this.#rawBaselines) baselines[key] = [...items];
    for (const [key, items] of this.#baselines) baselines[key] = items.map(encodeSchemeValue);
    return JSON.stringify({ v: 1, baselines });
  }

  restore(json: string): void {
    const trimmed = json.trim();
    if (trimmed === "") return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed) as unknown;
    } catch (error) {
      throw new Error("meta-reactivity: invalid baseline snapshot", { cause: error });
    }
    const parsed = baselineSnapshotSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error("meta-reactivity: invalid baseline snapshot");
    }
    this.#baselines.clear();
    this.#rawBaselines.clear();
    this.#pending.clear();
    for (const [key, items] of Object.entries(parsed.data.baselines)) {
      this.#rawBaselines.set(key, items);
    }
  }
}
