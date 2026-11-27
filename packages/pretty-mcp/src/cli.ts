#!/usr/bin/env node

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  catalogPath,
  generateCatalog,
  loadCalibration,
  loadCatalogDir,
  readCatalogFile,
  uncoveredFrom,
  uncoveredSerializersFrom,
} from "./catalog.js";
import { renderTool, splitIdentity, type RenderKind } from "./render.js";
import { defaultPaths, HelpRequested, normalizeParseArgsError, parseArgv, retrieve } from "./retrieve.js";
import { validateCatalogFile } from "./schema.js";

export { catalogIndex, generateCatalog, installedCatalogDir, loadCatalogDir, loadCatalogDirSync } from "./catalog.js";
export { fetchMcpServerTools, parseChromeToolReference, parseMcpToolsList, parsePlaywrightReadme } from "./official.js";
export { defaultPaths, HelpRequested, parseArgv, retrieve } from "./retrieve.js";

const USAGE = `pretty-mcp retrieve [--fetch] [--cache <path>] [--out <path>] [--docs-dir <path>]
pretty-mcp generate [--calibration <path>] [--catalog <dir>]
pretty-mcp uncovered [--calibration <path>] [--catalog <dir>] [--limit <n>] [--json] [--serializers]
pretty-mcp validate [--catalog <dir>]
pretty-mcp render --server <id> --tool <name> [--kind question|effect|result] [--line] [--args <json>] [--result <json>] [--catalog <dir>]

retrieve   rebuild calibration.json from the Smithery cache
generate   write per-server catalog files (schemas from calibration; keep templates)
uncovered  list tools with empty question or effect (residual queue)
           --serializers lists identity-covered tools still missing a result template
validate   verify all Mustache placeholders match opts / paintOpts schemas
render     mustache → markdown
`;

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function peel(argv: readonly string[]): string[] {
  return argv.length > 0 && argv[0] === "--" ? argv.slice(1) : [...argv];
}

function assertNoPositionals(positionals: readonly string[]): void {
  if (positionals.length > 0) throw new Error(`unknown argument: ${positionals[0]}`);
}

export async function runGenerate(argv: readonly string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: peel(argv),
      strict: true,
      allowPositionals: true,
      options: {
        calibration: { type: "string" },
        catalog: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw normalizeParseArgsError(error);
  }
  if (parsed.values.help) throw new HelpRequested();
  assertNoPositionals(parsed.positionals);
  const defaults = defaultPaths();
  const calibrationPath = parsed.values.calibration ?? defaults.outPath;
  const catalogDir = parsed.values.catalog ?? defaults.catalogDir;
  const counts = await generateCatalog(await loadCalibration(calibrationPath), catalogDir);
  process.stderr.write(`${JSON.stringify(counts)}\n`);
  process.stderr.write(`catalog ${catalogDir}\n`);
}

export async function runUncovered(argv: readonly string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: peel(argv),
      strict: true,
      allowPositionals: true,
      options: {
        calibration: { type: "string" },
        catalog: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean", default: false },
        serializers: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw normalizeParseArgsError(error);
  }
  if (parsed.values.help) throw new HelpRequested();
  assertNoPositionals(parsed.positionals);
  const defaults = defaultPaths();
  const calibrationPath = parsed.values.calibration ?? defaults.outPath;
  const catalogDir = parsed.values.catalog ?? defaults.catalogDir;
  const limitRaw = parsed.values.limit;
  const asJson = parsed.values.json;
  const serializers = parsed.values.serializers;
  const calibration = await loadCalibration(calibrationPath);
  const catalog = await loadCatalogDir(catalogDir);
  const all = serializers ? uncoveredSerializersFrom(calibration, catalog) : uncoveredFrom(calibration, catalog);
  const limit = limitRaw === undefined ? 50 : Number(limitRaw);
  const slice = limit === 0 ? all : all.slice(0, limit);
  const payload = {
    counts: {
      tools: calibration.counts.tools,
      uncovered: all.length,
      shown: slice.length,
    },
    uncovered: slice,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const noun = serializers ? "uncovered serializers" : "uncovered";
  process.stdout.write(`${payload.counts.uncovered} ${noun} of ${payload.counts.tools}\n`);
  for (const row of slice) {
    process.stdout.write(`${row.server}\t${row.tool}\n`);
  }
}

export async function runValidate(argv: readonly string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: peel(argv),
      strict: true,
      allowPositionals: true,
      options: {
        catalog: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw normalizeParseArgsError(error);
  }
  if (parsed.values.help) throw new HelpRequested();
  assertNoPositionals(parsed.positionals);
  const defaults = defaultPaths();
  const catalogDir = parsed.values.catalog ?? defaults.catalogDir;
  const catalog = await loadCatalogDir(catalogDir);
  if (catalog.size === 0) {
    throw new Error(`no catalog files found in ${catalogDir}`);
  }
  const errors: string[] = [];
  for (const file of catalog.values()) {
    errors.push(...validateCatalogFile(file));
  }
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  process.stdout.write(`validated ${catalog.size} catalog files (0 errors)\n`);
}

export async function runRender(argv: readonly string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: peel(argv),
      strict: true,
      allowPositionals: true,
      options: {
        catalog: { type: "string" },
        server: { type: "string" },
        tool: { type: "string" },
        kind: { type: "string" },
        line: { type: "boolean", default: false },
        args: { type: "string" },
        result: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw normalizeParseArgsError(error);
  }
  if (parsed.values.help) throw new HelpRequested();
  assertNoPositionals(parsed.positionals);
  const defaults = defaultPaths();
  const catalogDir = parsed.values.catalog ?? defaults.catalogDir;
  const server = parsed.values.server;
  const toolName = parsed.values.tool;
  const kindRaw = parsed.values.kind ?? "effect";
  const lineOnly = parsed.values.line;
  const argsRaw = parsed.values.args ?? "{}";
  const resultRaw = parsed.values.result;
  if (server === undefined || toolName === undefined) throw new Error("--server and --tool are required");
  if (kindRaw !== "question" && kindRaw !== "effect" && kindRaw !== "result") {
    throw new Error("--kind must be question, effect, or result");
  }
  const kind: RenderKind = kindRaw;
  const file = await readCatalogFile(catalogPath(catalogDir, server));
  if (file === undefined) throw new Error(`no catalog file for ${server}`);
  if (!(toolName in file.tools)) throw new Error(`no tool ${toolName} on ${server}`);
  const tool = file.tools[toolName]!;
  const rendered = renderTool(
    tool,
    kind,
    parseJsonObject(argsRaw, "--args"),
    resultRaw === undefined ? undefined : JSON.parse(resultRaw),
  );
  if (!rendered.ok) throw new Error(rendered.error);
  const text = lineOnly ? splitIdentity(rendered.markdown).line : rendered.markdown;
  process.stdout.write(`${text}\n`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  try {
    const command = argv.length === 0 ? "--help" : argv[0]!;
    if (command === "--help" || command === "-h") throw new HelpRequested();
    if (command === "generate") {
      await runGenerate(argv.slice(1));
      return;
    }
    if (command === "uncovered") {
      await runUncovered(argv.slice(1));
      return;
    }
    if (command === "validate") {
      await runValidate(argv.slice(1));
      return;
    }
    if (command === "render") {
      await runRender(argv.slice(1));
      return;
    }
    await retrieve(parseArgv(argv, defaultPaths()));
  } catch (error) {
    if (error instanceof HelpRequested) {
      process.stdout.write(USAGE);
      return;
    }
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}

function isDirectEntry(): boolean {
  const arg = process.argv.at(1);
  if (arg === undefined || arg === "") return false;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- comparing CLI entry path
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(arg) === fileURLToPath(import.meta.url);
  }
}

if (isDirectEntry()) {
  void main();
}
