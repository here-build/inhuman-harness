import chardet from "chardet";

import { TextFormatError } from "./errors.js";

const IGNORABLE_RTF_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "fldinst",
  "header",
  "footer",
  "headerl",
  "headerr",
  "headerf",
  "footerl",
  "footerr",
  "footerf",
  "footnote",
  "xe",
  "tc",
  "rxe",
  "bkmkstart",
  "bkmkend",
  "datafield",
  "themedata",
  "colorschememapping",
  "latentstyles",
  "datastore",
  "listtable",
  "listoverridetable",
  "revtbl",
  "rsidtbl",
  "xmlnstbl",
]);

function rtfCodepageToLabel(cpg: number): string {
  switch (cpg) {
    case 1251:
      return "windows-1251";
    case 1252:
      return "windows-1252";
    case 866:
      return "ibm866";
    case 20866:
      return "koi8-r";
    case 65001:
      return "utf-8";
    default: {
      const candidate = `windows-${cpg}`;
      try {
        new TextDecoder(candidate);
        return candidate;
      } catch {
        return "windows-1252";
      }
    }
  }
}

/**
 * Pure TypeScript RTF plain-text extractor supporting `\ansicpgN` hex escapes (`\'hh`),
 * `\uN` with `\ucN` fallback skipping, and `{\*\...}` / metadata destination skipping.
 */
export function extractRtfText(bytes: Uint8Array): string {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  }
  TextFormatError.invariant(/^\s*\{\\rtf/.test(source.slice(0, 64)), "RTF_INVALID_INPUT", "это не RTF");

  const stack: Array<{ uc: number; skip: boolean; firstToken: boolean }> = [];
  let currentUc = 1;
  let currentSkip = false;
  let firstToken = false;
  let fallbackSkip = 0;
  let codepage = "windows-1252";
  const out: string[] = [];
  let hexBytes: number[] = [];

  const flushHex = () => {
    if (hexBytes.length === 0) return;
    if (!currentSkip) {
      out.push(new TextDecoder(codepage).decode(Uint8Array.from(hexBytes)));
    }
    hexBytes = [];
  };

  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (ch === "{") {
      flushHex();
      stack.push({ uc: currentUc, skip: currentSkip, firstToken });
      firstToken = true;
      fallbackSkip = 0;
      i += 1;
      continue;
    }

    if (ch === "}") {
      flushHex();
      const prev = stack.pop();
      if (prev) {
        currentUc = prev.uc;
        currentSkip = prev.skip;
        firstToken = prev.firstToken;
      }
      fallbackSkip = 0;
      i += 1;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }

    if (ch === "\\") {
      const next = source[i + 1] ?? "";
      if (next === "*") {
        flushHex();
        if (firstToken) currentSkip = true;
        firstToken = false;
        i += 2;
        continue;
      }

      if (next === "'") {
        const hex = source.slice(i + 2, i + 4);
        i += 4;
        firstToken = false;
        if (fallbackSkip > 0) {
          fallbackSkip -= 1;
        } else if (!currentSkip && /^[0-9a-fA-F]{2}$/.test(hex)) {
          hexBytes.push(Number.parseInt(hex, 16));
        }
        continue;
      }

      if (/[a-zA-Z]/.test(next)) {
        flushHex();
        let j = i + 1;
        while (j < n && /[a-zA-Z]/.test(source[j]!)) j += 1;
        const word = source.slice(i + 1, j);

        let param: number | null = null;
        let k = j;
        if (source[k] === "-") k += 1;
        const digitsStart = k;
        while (k < n && /[0-9]/.test(source[k]!)) k += 1;
        if (k > digitsStart) {
          param = Number(source.slice(j, k));
          j = k;
        }
        if (source[j] === " ") j += 1;

        const isFirst = firstToken;
        firstToken = false;

        if (isFirst && IGNORABLE_RTF_DESTINATIONS.has(word)) {
          currentSkip = true;
        }

        if (word === "bin" && param !== null && param > 0) {
          i = Math.min(n, j + param);
          continue;
        }

        if (word === "ansicpg" && param !== null) {
          codepage = rtfCodepageToLabel(param);
        } else if (word === "uc" && param !== null) {
          currentUc = Math.max(0, param);
        } else if (word === "u" && param !== null) {
          if (!currentSkip) {
            const code = param < 0 ? param + 65536 : param;
            out.push(String.fromCharCode(code));
          }
          fallbackSkip = currentUc;
        } else if (!currentSkip) {
          if (word === "par" || word === "line") out.push("\n");
          else if (word === "tab") out.push("\t");
          else if (word === "emdash") out.push("—");
          else if (word === "endash") out.push("–");
          else if (word === "lquote") out.push("‘");
          else if (word === "rquote") out.push("’");
          else if (word === "ldblquote") out.push("“");
          else if (word === "rdblquote") out.push("”");
          else if (word === "bullet") out.push("•");
        }

        i = j;
        continue;
      }

      // Control symbol (\{, \}, \\, \~, \-, \_)
      flushHex();
      firstToken = false;
      i += 2;
      if (next === "{" || next === "}" || next === "\\") {
        if (fallbackSkip > 0) fallbackSkip -= 1;
        else if (!currentSkip) out.push(next);
      } else if (!currentSkip) {
        if (next === "~") out.push("\u00a0");
        else if (next === "_") out.push("-");
      }
      continue;
    }

    flushHex();
    firstToken = false;
    if (fallbackSkip > 0) {
      fallbackSkip -= 1;
    } else if (!currentSkip) {
      out.push(ch);
    }
    i += 1;
  }

  flushHex();
  return out.join("");
}

function cyrillicScore(text: string): number {
  let common = 0;
  let cyrillic = 0;
  let other = 0;
  for (const char of text) {
    if (/[А-Яа-яЁё]/.test(char)) {
      cyrillic += 1;
      if ("оеаинтсрвлкмдпуяыьзбгчйхжшюцщэфъ".includes(char)) common += 1;
    } else if (/[\u0080-\u00ff\u0400-\u04ff\u2500-\u259f]/.test(char)) {
      other += 1;
    }
  }
  return common - other * 2 - (cyrillic - common) * 0.5;
}

function normalizeChardetName(name: string): string | null {
  const lower = name.trim().toLowerCase();
  if (lower === "utf-8") return "utf-8";
  if (lower === "utf-16le" || lower === "utf-16be") return lower;
  if (lower === "windows-1251" || lower === "cp1251") return "windows-1251";
  if (lower === "koi8-r") return "koi8-r";
  if (lower === "ibm866" || lower === "cp866") return "ibm866";
  if (lower === "windows-1252" || lower === "iso-8859-1") return "windows-1252";
  try {
    new TextDecoder(lower);
    return lower;
  } catch {
    return null;
  }
}

/**
 * Decodes plain text bytes via BOM, binary rejection, strict UTF-8, and `chardet` + Cyrillic disambiguation.
 */
export function decodePlainText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }

  let controls = 0;
  for (const byte of bytes) {
    if (byte < 9 || (byte > 13 && byte < 32 && byte !== 27)) controls += 1;
  }
  TextFormatError.invariant(controls <= Math.max(8, bytes.length / 100), "TEXT_BINARY_INPUT", "это не текстовый файл");

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not UTF-8
  }

  const detected = chardet
    .analyse(bytes)
    .map((match) => normalizeChardetName(match.name))
    .filter((label): label is string => label !== null && label !== "utf-8");

  const candidates = [...new Set([...detected, "windows-1251", "koi8-r", "ibm866"])];
  let best = "";
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const label of candidates) {
    const text = new TextDecoder(label).decode(bytes);
    const score = cyrillicScore(text);
    if (score > bestScore) {
      best = text;
      bestScore = score;
    }
  }
  if (bestScore > 0) return best;
  const fallback = detected[0] ?? "windows-1252";
  return new TextDecoder(fallback).decode(bytes);
}
