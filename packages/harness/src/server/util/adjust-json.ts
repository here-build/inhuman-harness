import { readFileSync, writeFileSync } from "node:fs";

/**
 * Atomically read, transform, and rewrite a JSON file with 2-space indentation
 * and a trailing newline. Strips a leading UTF-8 BOM and treats missing, empty,
 * or unparsable files as `undefined`.
 */
export function adjustJson<T>(path: string, transformer: (raw: unknown) => T): T {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
  } catch {
    raw = undefined;
  }
  const next = transformer(raw);
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
