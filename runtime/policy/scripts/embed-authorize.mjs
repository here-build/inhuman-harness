import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(scriptDir, "..");
const sourcePath = join(pkgRoot, "authorize.scm");
const outPath = join(pkgRoot, "src", "generated", "authorize-program.ts");

const scm = readFileSync(sourcePath, "utf8");
const expected = [
  "/* eslint-disable prettier/prettier -- generated from authorize.scm by scripts/embed-authorize.mjs */",
  "// Do not edit by hand.",
  `export const AUTHORIZE_PROGRAM_SOURCE = ${JSON.stringify(scm)};`,
  "",
].join("\n");

if (process.argv.includes("--check")) {
  let actual;
  try {
    actual = readFileSync(outPath, "utf8");
  } catch {
    actual = "";
  }
  if (actual !== expected) {
    process.stderr.write(`${outPath} is out of date with ${sourcePath}\n`);
    process.exit(1);
  }
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, expected, "utf8");
}
