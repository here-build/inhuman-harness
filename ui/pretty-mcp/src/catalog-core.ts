import { isCovered, isSerializerCovered, optsSchemaForTool } from "./schema.js";
import { SHIPPED_CATALOG_BY_ID } from "./shipped-catalog.js";
import type {
  CalibratedServer,
  CalibratedTool,
  Calibration,
  CatalogEntryLike,
  CatalogFile,
  CatalogTool,
  JsonSchema,
  ToolArg,
  UncoveredSerializer,
  UncoveredTool,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function catalogSlug(id: string): string {
  return id.replaceAll("/", "__").replaceAll(":", "__");
}

function sortTools(tools: Record<string, CatalogTool>): Record<string, CatalogTool> {
  return Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b)));
}

export function candidateFromCalibrated(tool: CalibratedTool, previous?: CatalogTool): CatalogTool {
  const paintOpts = previous?.paintOpts ?? (tool as { readonly paintOpts?: readonly string[] }).paintOpts;
  const question = previous?.question ?? (tool as { readonly question?: string | null }).question ?? null;
  const effect = previous?.effect ?? (tool as { readonly effect?: string | null }).effect ?? null;
  return {
    description: tool.description,
    opts: optsSchemaForTool(tool.inputSchema, tool.args),
    question,
    effect,
    result: {
      schema: tool.outputSchema ?? previous?.result.schema ?? null,
      serializer: previous?.result.serializer ?? null,
    },
    ...(paintOpts !== undefined && paintOpts.length > 0 ? { paintOpts } : {}),
  };
}

export function fileFromServer(server: CalibratedServer, previous?: CatalogFile): CatalogFile {
  const incoming = new Map(server.tools.map((tool) => [tool.name, tool]));
  const tools: Record<string, CatalogTool> = {};
  for (const [name, tool] of incoming) {
    tools[name] = candidateFromCalibrated(tool, previous?.tools[name]);
  }
  if (previous !== undefined) {
    for (const [name, tool] of Object.entries(previous.tools)) {
      if (incoming.has(name)) continue;
      tools[name] = { ...tool, stale: true };
    }
  }
  return {
    id: server.id,
    displayName: server.displayName,
    source: server.source,
    description: server.description,
    tools: sortTools(tools),
  };
}

function argsFromJsonSchema(schema: JsonSchema): ToolArg[] {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? new Set(schema.required.filter((item): item is string => typeof item === "string"))
    : new Set<string>();
  const args: ToolArg[] = [];
  for (const [name, rawSpec] of Object.entries(properties)) {
    const spec = isRecord(rawSpec) ? rawSpec : {};
    const type =
      typeof spec.type === "string"
        ? spec.type
        : Array.isArray(spec.enum)
          ? "enum"
          : Array.isArray(spec.type) && typeof spec.type[0] === "string"
            ? spec.type[0]
            : "unknown";
    args.push({
      name,
      type,
      required: required.has(name),
      description: typeof spec.description === "string" ? spec.description : "",
    });
  }
  return args;
}

export function calibratedToolFromEntry(entry: CatalogEntryLike): CalibratedTool & {
  readonly paintOpts?: readonly string[];
  readonly question?: string | null;
  readonly effect?: string | null;
} {
  return {
    name: entry.wireName,
    description: entry.description,
    args: argsFromJsonSchema(entry.parameters),
    inputSchema: entry.parameters,
    ...(entry.outputSchema != null ? { outputSchema: entry.outputSchema } : {}),
    ...(entry.question !== undefined ? { question: entry.question } : {}),
    ...(entry.effect !== undefined ? { effect: entry.effect } : {}),
    ...(entry.paintOpts !== undefined && entry.paintOpts.length > 0 ? { paintOpts: entry.paintOpts } : {}),
  };
}

export function calibratedServerFromCatalogFile(file: CatalogFile): CalibratedServer {
  const tools: CalibratedTool[] = [];
  for (const [name, tool] of Object.entries(file.tools)) {
    if (tool.stale === true) continue;
    tools.push({
      name,
      description: tool.description,
      args: argsFromJsonSchema(tool.opts),
      inputSchema: tool.opts,
      ...(tool.result.schema !== null ? { outputSchema: tool.result.schema } : {}),
    });
  }
  return {
    id: file.id,
    displayName: file.displayName,
    source: file.source,
    description: file.description,
    tools,
  };
}

export function parseCatalogFile(raw: unknown): CatalogFile {
  if (!isRecord(raw)) throw new Error("catalog file must be an object");
  if (typeof raw.id !== "string" || !isRecord(raw.tools)) {
    throw new Error("catalog file missing id/tools");
  }
  return raw as CatalogFile;
}

export function parseCalibration(raw: unknown): Calibration {
  if (!isRecord(raw)) throw new Error("calibration must be an object");
  if (typeof raw.asOf !== "string" || !Array.isArray(raw.servers)) {
    throw new TypeError("calibration missing asOf/servers");
  }
  return raw as Calibration;
}

export type CatalogIndex = {
  readonly byId: ReadonlyMap<string, CatalogFile>;
};

const shippedIndex: CatalogIndex = { byId: SHIPPED_CATALOG_BY_ID };

/** Pure-JS index of the shipped catalogs (browser, Worker, and Node safe). */
export function shippedCatalogIndex(): CatalogIndex {
  return shippedIndex;
}

/** Exact id, then case-insensitive id / displayName. */
export function lookupCatalogTool(index: CatalogIndex, server: string, tool: string): CatalogTool | undefined {
  if (server === "" || tool === "") return undefined;
  const exact = index.byId.get(server)?.tools[tool];
  if (exact !== undefined) return exact;
  const needle = server.toLowerCase();
  for (const file of index.byId.values()) {
    if (file.id.toLowerCase() === needle || file.displayName.toLowerCase() === needle) {
      return file.tools[tool];
    }
  }
  return undefined;
}

export function uncoveredFrom(calibration: Calibration, catalog: Map<string, CatalogFile>): UncoveredTool[] {
  const out: UncoveredTool[] = [];
  for (const server of calibration.servers) {
    const file = catalog.get(server.id);
    for (const tool of server.tools) {
      const row = file?.tools[tool.name];
      if (row !== undefined && isCovered(row.question, row.effect)) continue;
      out.push({
        server: server.id,
        tool: tool.name,
        description: row?.description ?? tool.description,
        opts: row?.opts ?? optsSchemaForTool(tool.inputSchema, tool.args),
      });
    }
  }
  return out;
}

export function uncoveredSerializersFrom(
  calibration: Calibration,
  catalog: Map<string, CatalogFile>,
): UncoveredSerializer[] {
  const out: UncoveredSerializer[] = [];
  for (const server of calibration.servers) {
    const file = catalog.get(server.id);
    for (const tool of server.tools) {
      const row = file?.tools[tool.name];
      if (row === undefined || !isCovered(row.question, row.effect)) continue;
      if (isSerializerCovered(row.result.serializer)) continue;
      out.push({
        server: server.id,
        tool: tool.name,
        description: row.description,
        schema: row.result.schema,
      });
    }
  }
  return out;
}
