/**
 * Canonical `harness-toolkit` calibration derived from `SYSTEM_ENTRIES` and
 * `plugins/inhuman-plugin-tasks/behavior/tools.scm`.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  calibratedToolFromEntry,
  type CalibratedServer,
  type CalibratedTool,
  type JsonSchema,
} from "@inhuman.tools/pretty-mcp";
import { z } from "zod";

import { loadProgram } from "#harness/extensions/index.js";
import { KernelToolCatalog, type CatalogEntry } from "#harness/tool-catalog/index.js";

import { webExtractTool } from "./web-search/web-extract.js";
import { webSearchTool } from "./web-search/web-search.js";

import { SYSTEM_ENTRIES } from "./index.js";

function cleanJsonSchema(schema: z.ZodType): JsonSchema {
  const raw = z.toJSONSchema(schema) as JsonSchema;
  const { $schema: _drop, ...rest } = raw;
  return rest;
}

const OUTPUT_SCHEMAS: Readonly<Record<string, JsonSchema>> = {
  web_search: cleanJsonSchema(webSearchTool.output),
  web_extract: cleanJsonSchema(webExtractTool.output),
};

const PAINT_OPTS: Readonly<Record<string, readonly string[]>> = {
  write_file: ["existed"],
};

const req = createRequire(import.meta.url);

function defaultTasksPluginRoot(): string {
  try {
    return path.dirname(req.resolve("@inhuman.tools/plugin-tasks/package.json"));
  } catch {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(here, "../../../../plugins/inhuman-plugin-tasks");
  }
}

export async function buildHarnessToolkitCalibratedServer(
  tasksPluginRoot = defaultTasksPluginRoot(),
  extraEntries: readonly CatalogEntry[] = [],
): Promise<CalibratedServer> {
  const catalog = new KernelToolCatalog();
  catalog.replacePack([...SYSTEM_ENTRIES, ...extraEntries]);

  const tools: CalibratedTool[] = catalog.catalogEntries().map((entry) =>
    calibratedToolFromEntry({
      wireName: entry.wireName,
      description: entry.description,
      parameters: entry.parameters,
      outputSchema: OUTPUT_SCHEMAS[entry.wireName],
      question: entry.question,
      effect: entry.effect,
      paintOpts: PAINT_OPTS[entry.wireName],
    }),
  );

  const toolsPath = path.join(tasksPluginRoot, "behavior", "tools.scm");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- loading workspace tasks ABI module
  const source = readFileSync(toolsPath, "utf8");
  const registry = await loadProgram({
    agentId: "tasks",
    source,
    filename: toolsPath,
    revision: "pretty-mcp-sync",
    root: tasksPluginRoot,
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- loading relative Scheme files inside tasks plugin
    read: (filePath) => readFileSync(filePath, "utf8"),
    kind: "behavior",
  });

  for (const decl of registry.tools.values()) {
    if (decl.expose === "procedure" || decl.input == null) continue;
    tools.push(
      calibratedToolFromEntry({
        wireName: decl.name,
        description: decl.description,
        parameters: { ...decl.input.json },
        question: decl.question,
        effect: decl.effect,
      }),
    );
  }

  return {
    id: "harness-toolkit",
    displayName: "Harness dist toolkit",
    source: "toolkit",
    description: "Always-available filesystem tools plus shell, web_search, web_extract, scheme_repl, and task tools.",
    tools,
  };
}
