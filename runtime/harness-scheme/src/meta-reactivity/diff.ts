/**
 * Identity is a view over a stored item list. `equal?` is the value's
 * `arrival/tagless-final/equals` (Arrival's one structuralEqual).
 *
 * NOT X — fails because Y:
 * - Default identity is position, not `eq?` of the box — boxes are new every period.
 * - An identity change is remove+add, not `changed` — `changed` is same id, different item.
 * - First snapshot (no baseline) is an empty delta — establishing the baseline is not `added`.
 * - Duplicate identities in one snapshot are an error — silent merge drops an item.
 */
import { jsToScheme, toJS, type CallCtx, type SchemeValue } from "@here.build/arrival";
import { is_applyable } from "@here.build/arrival/host-internals";
import { ANil, APair, AValue, nil } from "@here.build/arrival/reflect-internals";
import invariant from "tiny-invariant";

export type Identified =
  | { readonly kind: "position"; readonly index: number; readonly item: SchemeValue }
  | { readonly kind: "value"; readonly id: SchemeValue; readonly item: SchemeValue };

export type ListDiff = {
  readonly added: SchemeValue[];
  readonly removed: SchemeValue[];
  readonly changed: Array<readonly [next: SchemeValue, prev: SchemeValue]>;
};

const EMPTY_DIFF: ListDiff = { added: [], removed: [], changed: [] };

function isBorrowedJs(value: unknown): value is AValue & { readonly source: unknown } {
  return value instanceof AValue && "source" in value;
}

function borrowedEqual(a: unknown, b: unknown, seen: WeakMap<object, WeakSet<object>>): boolean {
  const ua = isBorrowedJs(a) ? a.source : a;
  const ub = isBorrowedJs(b) ? b.source : b;
  if (Object.is(ua, ub)) return true;
  if (ua instanceof AValue) return ua["arrival/tagless-final/equals"](ub);
  if (ub instanceof AValue) return ub["arrival/tagless-final/equals"](ua);
  if (ua == null || ub == null || typeof ua !== "object" || typeof ub !== "object") return false;
  if (seen.get(ua)?.has(ub)) return true;
  const partners = seen.get(ua) ?? new WeakSet<object>();
  partners.add(ub);
  seen.set(ua, partners);
  if (Array.isArray(ua) || Array.isArray(ub)) {
    if (!Array.isArray(ua) || !Array.isArray(ub) || ua.length !== ub.length) return false;
    return ua.every((item, idx) => borrowedEqual(item, ub[idx], seen));
  }
  const ka = Object.keys(ua);
  const kb = Object.keys(ub);
  if (ka.length !== kb.length) return false;
  const ra = ua as Record<string, unknown>;
  const rb = ub as Record<string, unknown>;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(rb, k) && borrowedEqual(ra[k], rb[k], seen));
}

export function schemeEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isBorrowedJs(a) && isBorrowedJs(b)) return borrowedEqual(a, b, new WeakMap());
  if (a instanceof AValue) return a["arrival/tagless-final/equals"](b);
  if (b instanceof AValue) return b["arrival/tagless-final/equals"](a);
  return false;
}

export function sameIdentity(a: Identified, b: Identified): boolean {
  if (a.kind === "position" && b.kind === "position") return a.index === b.index;
  if (a.kind === "value" && b.kind === "value") return schemeEqual(a.id, b.id);
  return false;
}

function fastIdentityKey(item: Identified): string | null {
  if (item.kind === "position") return `p:${item.index}`;
  const id = item.id;
  if (!(id instanceof AValue)) return null;
  const raw = id.valueOf();
  if (typeof raw === "string") return `s:${id.kind}:${raw}`;
  if (typeof raw === "number") return Number.isNaN(raw) ? "n:NaN" : `n:${raw}`;
  if (typeof raw === "boolean") return raw ? "b:1" : "b:0";
  if (raw === null) return "z:null";
  return null;
}

type IdentityIndex = {
  readonly fast: Map<string, Identified>;
  readonly slow: Identified[];
};

function buildIdentityIndex(items: readonly Identified[]): IdentityIndex {
  const fast = new Map<string, Identified>();
  const slow: Identified[] = [];
  for (const item of items) {
    const key = fastIdentityKey(item);
    if (key !== null) {
      if (fast.has(key)) throw new Error("meta-reactivity: duplicate identity");
      fast.set(key, item);
    } else {
      if (slow.some((prior) => sameIdentity(prior, item))) {
        throw new Error("meta-reactivity: duplicate identity");
      }
      slow.push(item);
    }
  }
  return { fast, slow };
}

function lookupIdentity(index: IdentityIndex, item: Identified): Identified | undefined {
  const key = fastIdentityKey(item);
  if (key !== null) return index.fast.get(key);
  return index.slow.find((prior) => sameIdentity(prior, item));
}

export function assertUniqueIdentities(items: readonly Identified[]): void {
  buildIdentityIndex(items);
}

function isBorrowedJsArray(value: unknown): boolean {
  return value instanceof AValue && Array.isArray((value as { source?: unknown }).source);
}

function asJsArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return [...value];
  if (value instanceof ANil || value instanceof APair || isBorrowedJsArray(value)) {
    const js = toJS(value as SchemeValue);
    if (Array.isArray(js)) return [...js];
  }
  throw new Error("meta-reactivity: expected a proper list");
}

export function listItems(runCtx: CallCtx["runCtx"], value: unknown): SchemeValue[] {
  // toJS of a pair is an egress array; keyword accessors door on raw JS (no get
  // term). jsToScheme re-admits the original box; MCP rows become AJSObject.
  return asJsArray(value).map((item) => (item instanceof AValue ? (item as SchemeValue) : jsToScheme(runCtx, item)));
}

export function schemeList(runCtx: CallCtx["runCtx"], items: unknown): SchemeValue {
  const boxed = listItems(runCtx, items);
  return boxed.length === 0 ? nil : APair.fromArray(runCtx, boxed, false);
}

function applyIdentity(identity: SchemeValue, item: SchemeValue, callCtx: CallCtx): unknown {
  invariant(is_applyable(identity), "meta-reactivity: :identity must be callable");
  return identity["arrival/tagless-final/apply"]([item], callCtx);
}

export async function identifyItems(
  items: readonly SchemeValue[],
  identity: SchemeValue | undefined,
  callCtx: CallCtx,
): Promise<Identified[]> {
  if (identity === undefined) {
    return items.map((item, index) => ({ kind: "position", index, item }));
  }
  const out: Identified[] = [];
  for (const item of items) {
    const id = (await applyIdentity(identity, item, callCtx)) as SchemeValue;
    out.push({ kind: "value", id, item });
  }
  assertUniqueIdentities(out);
  return out;
}

export function diffLists(prev: readonly Identified[] | undefined, next: readonly Identified[]): ListDiff {
  const nextIndex = buildIdentityIndex(next);
  if (prev === undefined) return EMPTY_DIFF;
  const prevIndex = buildIdentityIndex(prev);
  const added: SchemeValue[] = [];
  const changed: Array<readonly [SchemeValue, SchemeValue]> = [];
  for (const n of next) {
    const p = lookupIdentity(prevIndex, n);
    if (p === undefined) {
      added.push(n.item);
    } else if (!schemeEqual(n.item, p.item)) {
      changed.push([n.item, p.item]);
    }
  }
  const removed: SchemeValue[] = [];
  for (const p of prev) {
    if (lookupIdentity(nextIndex, p) === undefined) {
      removed.push(p.item);
    }
  }
  return { added, removed, changed };
}
