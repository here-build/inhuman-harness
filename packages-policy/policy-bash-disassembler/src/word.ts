import type { Word, WordPart } from "unbash";

const PARTLESS_FORBIDDEN = /[*?[\\$`]/;

export function isLiteralWord(word: Word): boolean {
  if (word.parts === undefined) {
    return !PARTLESS_FORBIDDEN.test(word.text) && !word.text.startsWith("~");
  }
  return word.parts.every(partIsLiteral);
}

/**
 * Stricter than `isLiteralWord`: a word bash would pass through unchanged. Quoted
 * text is literal (`'a*'`, `"a b"`); an unquoted `*` `?` `[` glob, a `~` home, a
 * variable, a substitution, a brace/extglob form is not.
 */
export function isInertWord(word: Word): boolean {
  const unescaped = (text: string): string => text.replaceAll(/\\./g, "");
  if (word.parts === undefined || word.parts.length === 0) {
    const text = unescaped(word.text);
    return !/[*?[$`]/.test(text) && !text.startsWith("~");
  }
  return word.parts.every((part, i) => {
    if (part.type === "Literal") {
      const text = unescaped(part.value);
      return !/[*?[$`]/.test(text) && !(i === 0 && text.startsWith("~"));
    }
    return partIsLiteral(part);
  });
}

function partIsLiteral(part: WordPart): boolean {
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
      return true;
    case "AnsiCQuoted":
      return !part.value.includes("\0");
    case "DoubleQuoted":
      return part.parts.every((child) => child.type === "Literal");
    default:
      return false;
  }
}
