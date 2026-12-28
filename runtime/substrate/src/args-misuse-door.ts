// args-misuse-door — render the LOCALIZED args-misuse teaching.
//
// args-misuse.ts answers "WHICH param failed" (localization, pure); this file answers
// "WHAT to say about it" (rendering, pure); the tracker answers "HOW MUCH to say"
// (escalation level); DoorSession.appendArgsTeaching carries the telemetry. The caller
// (runner.ts's misuse branch) composes all four and appends the result below the
// preserved verbatim first line — H-4's pass-through is never touched here.
//
// Frozen line HEADS (design doc §4 — heads only; the interpolated content is
// schema-derived and follows the schema):
//   `\n  Failing argument: :<param> — `   (L1 fact)
//   `\n  Retry shape: `                   (L1 script)
//   `\n  Parameter :<param> in full — `   (L2 head; closed-world clause frozen when present)
//   `\n  This is rejected shape #<n> for :<param> on this tool.`  (L3 head)
//   `the key you want is :<key>.`         (case-B explicit-fact clause)

import type { Localized } from "./args-misuse.js";
import { isTightKeyMatch, nonBareKwargKeys } from "./doors.js";
import { renderExampleLiteral, stubValue, synthesizeParamValue } from "./example-call.js";
import { orderedFields, type JsonSchemaProperty, type ToolJsonSchema } from "./tool-schema.js";

/** Same 60-char truncation convention as arrival-manifold bind.ts's `previewOf` and arrival's
 *  kwargs-rejection.ts (design doc §2.3/§2.5 — one preview convention across the family). */
const PREVIEW_MAX = 60;

function previewOf(v: unknown): string {
  const rendered = JSON.stringify(v) ?? String(v);
  return rendered.length > PREVIEW_MAX ? `${rendered.slice(0, PREVIEW_MAX)}...` : rendered;
}

/** L2 dump size cap (design doc open question 4's proposed bound): a pathological sub-schema
 *  must not turn the "earned by a repeat failure" dump into its own token hazard. */
const MAX_DUMP_KEY_LINES = 24;

/** The type word for one dump line — a deliberately MINIMAL local token (scalars, enums,
 *  one-level arrays, `{…}` for nested objects). The full recursive shape renderer lives
 *  binder-side (arrival-manifold's tool-signature.ts — the package boundary points the wrong
 *  way to share it), and the dump's job is the KEY LIST + descriptions; the signature line the
 *  model already holds carries the deep shapes. */
function dumpToken(prop: JsonSchemaProperty, depth = 0): string {
  if (prop.enum && prop.enum.length > 0) return prop.enum.map((v) => JSON.stringify(v)).join("|");
  const t = prop.type;
  if (Array.isArray(t)) return t.map((x) => (x === "null" ? "nil" : x === "integer" ? "number" : x)).join("|");
  if (t === "array") return `[${prop.items ? dumpToken(prop.items, depth) : "value"}]`;
  if (t === "object" || prop.properties) {
    if (depth >= 1 || !prop.properties) return "{…}";
    const inner = orderedFields(prop)
      .map(({ name, optional, prop: p }) => `${name}:${dumpToken(p, depth + 1)}${optional ? "?" : ""}`)
      .join(", ");
    return `{${inner}}`;
  }
  if (t === "integer") return "number";
  return typeof t === "string" ? t : "value";
}

/** The first sentence of a schema description — the menu's per-key gloss (design doc §2.3
 *  Case A: "key + first-clause-of-description makes the semantic pick explicit"). Splits on
 *  any sentence terminator, and hard-caps the gloss — a description with no terminal
 *  punctuation would otherwise ride the menu whole (a token hazard on a line that repeats
 *  per key). */
const MAX_GLOSS_CHARS = 80;

/** A sentence "boundary" that is actually a common abbreviation — `e.g. distance(...)`
 *  must not truncate the gloss to "…, e.g." (an abbreviation split would render a
 *  misleading menu). */
const ABBREV_TAIL = /\b(?:e\.g|i\.e|etc|vs|cf)\.$/i;

function firstClause(description: string | undefined): string | undefined {
  if (!description) return undefined;
  const clause = description.split(/(?<=[.!?])\s/, 1)[0]!.trim();
  const gloss = clause.length === 0 || ABBREV_TAIL.test(clause) ? description.trim() : clause;
  if (gloss.length === 0) return undefined;
  return gloss.length > MAX_GLOSS_CHARS ? `${gloss.slice(0, MAX_GLOSS_CHARS)}…` : gloss;
}

/** `{k1, k2, …}` — the lean L1 key list (keys only, no descriptions: L1 is the lean rung).
 *  Ordered via `orderedFields`, the SAME required-first rule the L2 dump and the signature
 *  renderer use — the two surfaces must never disagree on order for the same param. */
function keyListOf(subSchema: JsonSchemaProperty): string {
  return `{${orderedFields(subSchema)
    .map(({ name }) => name)
    .join(", ")}}`;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

interface RetryShape {
  /** The composed retry expr — parseable by construction (holes are reader block comments). */
  expr: string;
  /** Optional trailing menu clause, appended after ` — `. */
  menu?: string;
}

/** The case-B rename: exactly ONE bad key, tight-matching exactly ONE declared sub-schema
 *  key, on a sent plain-object param — the copy-paste-correct fix rendered from the model's
 *  OWN data (their data is never "our invention", so no holes needed). Returns the renamed
 *  key too (the explicit-fact clause names it). */
function tightKeyRename(
  localized: Localized,
): { renamed: Record<string, unknown>; from: string; to: string } | undefined {
  const { clue, subSchema, sentValue } = localized;
  if (clue.kind !== "unexpected-keys" || clue.tokens.length !== 1) return undefined;
  if (!isPlainObject(sentValue)) return undefined;
  const bad = clue.tokens[0]!;
  const declared = Object.keys(subSchema.properties ?? {});
  const matches = declared.filter((k) => isTightKeyMatch(bad, k));
  if (matches.length !== 1) return undefined;
  const to = matches[0]!;
  // The target key ALREADY EXISTS on the sent object (the model sent both `term` and
  // `terms`, thrashing) — a rename would silently CLOBBER the model's own `term` value and
  // still read as an explicit fact. Decline; the menu path teaches without destroying data.
  if (to in sentValue) return undefined;
  const renamed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sentValue)) renamed[k === bad ? to : k] = v;
  return { renamed, from: bad, to };
}

/** Compose the whole `Retry shape:` expr — the model's OWN call with ONLY the failing param
 *  rewritten (design doc §2.3). `undefined` when no faithful expr exists: a nested failing
 *  path (rewriting the container would drop its healthy siblings), absent sent args (nothing
 *  of the model's to echo), or a top-level key outside the `:keyword` grammar (the
 *  bareToolCallDoor precedent — degrade to the fact line + signature, never broken syntax). */
export function buildRetryShape(
  qualifiedName: string,
  sentArgs: Record<string, unknown> | undefined,
  localized: Localized,
): RetryShape | undefined {
  if (localized.path.length !== 1) return undefined;
  if (sentArgs === undefined) return undefined;
  const param = localized.path[0]!;
  const withParam = param in sentArgs ? sentArgs : { ...sentArgs, [param]: undefined };
  if (nonBareKwargKeys(withParam).length > 0) return undefined;

  let rendered: string;
  let menu: string | undefined;
  const rename = tightKeyRename(localized);
  if (rename) {
    rendered = renderExampleLiteral(rename.renamed);
  } else {
    const { subSchema } = localized;
    const fields = orderedFields(subSchema);
    if ((subSchema.type === "object" || subSchema.properties) && fields.length > 0) {
      const first = fields[0]!;
      const skeleton = { [first.name]: stubValue(first.prop, 0) };
      const menuEntries = fields
        .map(({ name, prop }) => {
          const gloss = firstClause(prop.description);
          return gloss ? `${name} (${gloss})` : name;
        })
        .join(", ");
      rendered = renderExampleLiteral(skeleton);
      menu = `:${first.name} is one example key; pick the key matching your intent: ${menuEntries}`;
    } else {
      rendered = synthesizeParamValue(subSchema);
    }
  }

  const kwargs = Object.entries(withParam)
    .map(([k, v]) => `:${k} ${k === param ? rendered : renderExampleLiteral(v)}`)
    .join(" ");
  return { expr: `(${qualifiedName} ${kwargs})`, ...(menu ? { menu } : {}) };
}

/** The discovery nudge appended to a MISSING-REQUIRED fact line: a model missing a required
 *  value (e.g. a `repo_path` / resource locator) tends to freeze and ask the user instead of
 *  enumerating it — the manifold hides tools behind one REPL, so a missing arg reads as
 *  blocking. A required value you lack is a cue to DISCOVER, not to ask: another bound tool
 *  usually lists/searches for it. Deliberately tool-agnostic (no invented tool name — the
 *  never-guess discipline); the signature list already shows what's bound. */
const DISCOVERY_NUDGE =
  " If you don't have a value for it, discover it with a listing/search tool from the bound set" +
  " (enumerate the resource) rather than asking the user for it.";

/** Render the full localized teaching body for one misuse failure at escalation `level` —
 *  the suffix appended below the verbatim first line (before the `Signature:` echo). L1
 *  always re-renders (the model may not have the first door in a compacted context, design
 *  doc §2.3 L2); L2 appends the dump at level ≥ 2; L3 appends the anti-guess script at
 *  level ≥ 3. */
export function renderArgsMisuseTeaching(input: {
  qualifiedName: string;
  sentArgs: Record<string, unknown> | undefined;
  localized: Localized;
  level: 1 | 2 | 3;
}): string {
  const { qualifiedName, sentArgs, localized, level } = input;
  const { clue, subSchema, sentValue } = localized;
  const paramHead = localized.path.join(".");
  const shape = subSchema.properties
    ? `an object with keys ${keyListOf(subSchema)}`
    : `a value of type ${dumpToken(subSchema)}`;

  let factClause: string;
  switch (clue.kind) {
    case "value-mismatch": {
      const sentKind = sentValue === null || sentValue === undefined ? "nil" : Array.isArray(sentValue) ? "array" : typeof sentValue;
      factClause = `you sent the ${sentKind} ${previewOf(sentValue)}; :${paramHead} takes ${shape}.`;
      break;
    }
    case "unexpected-keys": {
      const bad = clue.tokens.map((k) => `:${k}`).join(", ");
      const rename = tightKeyRename(localized);
      factClause = rename
        ? `it has no key :${rename.from}; the key you want is :${rename.to}.`
        : `it has no key${clue.tokens.length > 1 ? "s" : ""} ${bad}; its keys are ${keyListOf(subSchema)}.`;
      break;
    }
    case "required-key":
      factClause =
        clue.tokens[0] === paramHead
          ? `it is required and was not sent; it takes ${shape}.${DISCOVERY_NUDGE}`
          : `it is missing the required key :${clue.tokens[0]}.`;
      break;
    case "own-unknown-key":
      factClause = `you sent :${clue.tokens[0]} — no such parameter; the key you want is :${paramHead}.`;
      break;
    case "own-decode":
      factClause = clue.issue?.startsWith("missing")
        ? `it is required and was not sent; it takes ${shape}.${DISCOVERY_NUDGE}`
        : `the tool's schema rejected it; :${paramHead} takes ${shape}.`;
      break;
    case "zod-path":
      factClause = `the tool's schema rejected it; :${paramHead} takes ${shape}.`;
      break;
  }

  let body = `\n  Failing argument: :${paramHead} — ${factClause}`;
  const retry = buildRetryShape(qualifiedName, sentArgs, localized);
  if (retry) body += `\n  Retry shape: ${retry.expr}${retry.menu ? ` — ${retry.menu}` : ""}`;

  const closedWorld = subSchema.additionalProperties === false || clue.kind === "unexpected-keys";
  const fields = orderedFields(subSchema);

  if (level >= 2) {
    if (fields.length === 0) {
      const desc = subSchema.description ? ` — ${subSchema.description}` : "";
      body += `\n  Parameter :${paramHead} in full — ${dumpToken(subSchema)}${desc}`;
    } else {
      const head = closedWorld
        ? `\n  Parameter :${paramHead} in full — an object; only these keys exist (any other key is rejected):`
        : `\n  Parameter :${paramHead} in full — an object with keys:`;
      const shown = fields.slice(0, MAX_DUMP_KEY_LINES);
      const lines = shown.map(({ name, optional, prop }) => {
        const desc = prop.description ? ` — ${prop.description}` : "";
        return `\n    ${name}:${dumpToken(prop)}${optional ? "?" : ""}${desc}`;
      });
      const overflow =
        fields.length > shown.length
          ? `\n    … +${fields.length - shown.length} more keys — narrow with the signature above`
          : "";
      body += head + lines.join("") + overflow;
    }
  }

  if (level >= 3) {
    const hasKeys = fields.length > 0;
    const listClause = hasKeys
      ? closedWorld
        ? "The key list above is COMPLETE — do not invent further key names or syntaxes."
        : "The key list above is everything the schema declares — do not invent further key names or syntaxes."
      : "The type shown above is what the schema declares — do not invent further value shapes or syntaxes.";
    const escape = hasKeys
      ? "If none of these keys expresses your intent, this tool cannot express it: pick a "
      : "If this parameter cannot express your intent, this tool cannot express it: pick a ";
    body += `\n  This is rejected shape #${level} for :${paramHead} on this tool. ${listClause} ${
      escape
    }different tool, or work from the evidence you already have.`;
  }

  return body;
}

/** The Level-⊥ backstop (design doc §2.3): a repeatedly-UNLOCALIZABLE misuse on one tool
 *  escalates at L2+ to the full input-schema dump — all params, all keys, all descriptions;
 *  deliberately expensive and deliberately late ("when in doubt, eventually show
 *  everything"). Rendered below the ordinary Signature + Example fallback. */
export function renderFullSchemaTeaching(qualifiedName: string, schema: ToolJsonSchema | undefined): string {
  const fields = orderedFields(schema);
  if (fields.length === 0) return "";
  const lines = fields.map(({ name, optional, prop }) => {
    const desc = prop.description ? ` — ${prop.description}` : "";
    return `\n    :${name} ${dumpToken(prop)}${optional ? "?" : ""}${desc}`;
  });
  return `\n  Full input schema for ${qualifiedName} (every parameter):${lines.join("")}`;
}
