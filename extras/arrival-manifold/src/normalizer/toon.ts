/**
 * Strict TOON (Token-Oriented Object Notation) recognizer backed by `@toon-format/toon`.
 *
 * Design law: strict-or-refuse (response-normalizer.md §3.5 / §4.2).
 * Uses the official `@toon-format/toon` decoder in strict mode (`{ strict: true }`),
 * gated so that non-TOON inputs (empty text, bare scalars, JSON/Python literals,
 * Markdown prose/reference links, and scalar-only YAML-like `key: value` blocks)
 * are always refused rather than misclassified.
 */

import { decode, ToonDecodeError } from "@toon-format/toon";

import { findUnsafeNumber, type ParseOutcome, unsafeNumberReason } from "./json.js";

const FORMAT = "toon";
const BRACKET_LEN_RE = /^(?:0|[1-9]\d*)$/;

function hasUnquotedColon(text: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inQuotes = false;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ":") {
      return true;
    }
  }
  return false;
}

/**
 * True if a trimmed source line has the syntax of a TOON array/tabular header
 * (`[N]:`, `key[N]{f1,f2}:` — with optional `- ` list prefix, delimiter flag,
 * keyed `:` marker, or nested field groups), excluding Markdown reference links
 * such as `[1]: https://example.com`.
 */
export function isToonArrayHeaderLine(trimmed: string): boolean {
  let rest = trimmed;
  if (rest.startsWith("- ")) {
    rest = rest.slice(2).trimStart();
  } else if (rest === "-") {
    return false;
  }

  let bracketStart: number;
  if (rest.startsWith('"')) {
    let i = 1;
    let closed = false;
    while (i < rest.length) {
      const ch = rest.charAt(i);
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      i++;
    }
    if (!closed || rest.charAt(i) !== "[") return false;
    bracketStart = i;
  } else {
    bracketStart = rest.indexOf("[");
    if (bracketStart === -1) return false;
    const keyPart = rest.slice(0, bracketStart);
    if (/[\s:"']/.test(keyPart)) return false;
  }

  const bracketEnd = rest.indexOf("]", bracketStart + 1);
  if (bracketEnd === -1) return false;

  let seg = rest.slice(bracketStart + 1, bracketEnd);
  if (seg.endsWith("\t") || seg.endsWith("|")) {
    seg = seg.slice(0, -1);
  }
  if (seg.endsWith(":")) {
    seg = seg.slice(0, -1);
  }
  if (!BRACKET_LEN_RE.test(seg)) return false;

  let afterBracket = bracketEnd + 1;
  if (rest.charAt(afterBracket) === "{") {
    let depth = 0;
    let inQuotes = false;
    let braceEnd = -1;
    for (let i = afterBracket; i < rest.length; i++) {
      const ch = rest.charAt(i);
      if (inQuotes) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === '"') inQuotes = false;
        continue;
      }
      if (ch === '"') {
        inQuotes = true;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          braceEnd = i;
          break;
        }
      }
    }
    if (braceEnd === -1) return false;
    afterBracket = braceEnd + 1;
  }

  if (rest.charAt(afterBracket) !== ":") return false;

  if (bracketStart === 0) {
    const inline = rest.slice(afterBracket + 1).trim();
    if (inline !== "" && hasUnquotedColon(inline)) return false;
  }

  return true;
}

function formatToonDecodeError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  const expectedGot =
    /Expected (\d+) (tabular rows|inline-form values|list-form items|keyed entries), but got (\d+)/.exec(msg);
  if (expectedGot) {
    const kind = expectedGot[2] === "tabular rows" ? "row count" : "value count";
    return `declared length [${expectedGot[1]}] does not match actual ${kind} ${expectedGot[3]} (${msg})`;
  }
  const expectedMore = /Expected (\d+) (?:tabular rows|list-form items), but found more/.exec(msg);
  if (expectedMore) {
    return `declared length [${expectedMore[1]}] does not match actual row count: found more than ${expectedMore[1]} (${msg})`;
  }
  const arity = /Expected (\d+) tabular row values, but got (\d+)/.exec(msg);
  if (arity) {
    const lineNum = error instanceof ToonDecodeError && error.line !== undefined ? ` at line ${error.line}` : "";
    return `row arity mismatch${lineNum}: expected ${arity[1]} field(s), got ${arity[2]} (${msg})`;
  }
  if (msg.includes("Unexpected content after the document root")) {
    return `trailing content after document root (${msg})`;
  }
  if (msg.includes("Duplicate sibling key")) {
    return `duplicate key (${msg})`;
  }
  return msg;
}

export function parseToonStrict(input: string): ParseOutcome {
  const body = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const trimmed = body.trim();
  if (trimmed === "") {
    return { ok: false, reason: "empty input is not TOON" };
  }

  // JSON objects/arrays and Python dicts/lists are owned by their dedicated recognizers;
  // `@toon-format/toon` would otherwise read `{` or `[` lines with `:` as unquoted TOON keys.
  if (trimmed.startsWith("{")) {
    return { ok: false, reason: "input starting with '{' is not TOON" };
  }

  const lines = body.split(/\r?\n/);
  let firstNonBlankTrimmed: string | undefined;
  let hasArrayHeader = false;

  for (const line of lines) {
    const lineTrim = line.trim();
    if (lineTrim === "") continue;
    firstNonBlankTrimmed ??= lineTrim;
    // `@toon-format/toon` silently treats leading `#` lines as comments, which would drop
    // Markdown headings ahead of TOON blocks instead of handing them to envelope detection.
    if (lineTrim.startsWith("#")) {
      return { ok: false, reason: "leading '#' lines (Markdown headings/comments) are not accepted as TOON" };
    }
    if (isToonArrayHeaderLine(lineTrim)) {
      hasArrayHeader = true;
    }
  }

  if (firstNonBlankTrimmed?.startsWith("[") && !isToonArrayHeaderLine(firstNonBlankTrimmed)) {
    return { ok: false, reason: "bracketed root input is not a valid TOON array header" };
  }

  if (!hasArrayHeader) {
    return {
      ok: false,
      reason:
        "no tabular/array construct ([N]{...}: or [N]:) found anywhere in the document — a scalar-only " +
        "key:value block is structurally indistinguishable from plain YAML/prose and is refused by design",
    };
  }

  let value: unknown;
  try {
    value = decode(input, { strict: true });
  } catch (error) {
    return { ok: false, reason: formatToonDecodeError(error) };
  }

  if (value === null || typeof value !== "object") {
    return { ok: false, reason: "TOON decoded to a scalar, not a structured object or array" };
  }

  const unsafe = findUnsafeNumber(value);
  if (unsafe !== undefined) return { ok: false, reason: unsafeNumberReason(unsafe) };
  return { ok: true, value, format: FORMAT };
}
