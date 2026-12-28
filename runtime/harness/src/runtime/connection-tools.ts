/**
 * Expand connection-sourced tools into the one catalog table.
 * Wire modelName (mcp__{slug}__…) is projection for tools[] only — route by
 * connectionKey (+ serverToolName), never by re-parsing the wire name.
 *
 * Membership is yaml MCP ConnectionSpecs. Tools ride `spec.live.tools`
 * (expectation runtime mirrors instance state extras onto live at ensure). Catalog is
 * projection, not an execute door.
 */
import type { ConnectionSpec } from "@inhuman.tools/harness-model/expectations";
import { DisposableClass } from "@inhuman.tools/harness-commons";
import { SCHEME_RESERVED_TOOL_NAMES } from "@inhuman.tools/harness-scheme";
import { autorun, computed, type IReactionDisposer } from "mobx";

import {
  discoverMcpConnectionTools,
  isMcpDriver,
  mcpCatalogClassOf,
  mcpToolSeveritySettingOf,
  type McpListedTool,
} from "#harness/providers/mcp/wire.js";
import type { CatalogEntry, KernelToolCatalog } from "#harness/tool-catalog/index.js";

import { bindMcpFaces, clearMcpFaces, mcpServerFace, type McpServerFace } from "./bot-mcp.js";
import { isPrivatePluginConnection, mcpWireName } from "./private-plugin-mcp.js";

const BARE_MCP_NAME_RE = /^[\w-]{1,64}$/;
const RESERVED_MCP_PREFIX_RE = /^(?:mcp__|call__|agent__|task__|goal__)/;

function entriesOf(
  connectionKey: string,
  tools: readonly McpListedTool[],
  toolSeverity: unknown,
  allowBareNames: boolean,
  takenBareNames: Set<string>,
): readonly CatalogEntry[] {
  const seen = new Set<string>();
  return tools.flatMap((tool) => {
    const name = tool.serverToolName;
    const bare =
      allowBareNames &&
      BARE_MCP_NAME_RE.test(name) &&
      !RESERVED_MCP_PREFIX_RE.test(name) &&
      !SCHEME_RESERVED_TOOL_NAMES.has(name) &&
      !takenBareNames.has(name);
    const modelName = bare ? name : mcpWireName(connectionKey, name);
    // One server's duplicate must not take down the catalog every session reads. First wins.
    if (seen.has(modelName)) return [];
    seen.add(modelName);
    if (bare) takenBareNames.add(name);
    return {
      wireName: modelName,
      ...(bare ? { fallbackWireName: mcpWireName(connectionKey, name) } : {}),
      description: tool.description ?? tool.serverToolName,
      class: mcpCatalogClassOf(tool.serverToolName, tool.class, toolSeverity),
      representation: "symbol",
      parameters: tool.parameters,
      source: {
        kind: "connection" as const,
        connectionKey,
        serverToolName: tool.serverToolName,
      },
    };
  });
}

/**
 * Kernel-lifetime owner of MCP catalog slices. A session must never own these:
 * many sessions share one kernel catalog. Tools appear when connection ensure mirrors
 * connection `state.tools` onto ConnectionSpec.live.
 */
export class McpConnectionToolCatalogHost extends DisposableClass {
  readonly #keep: IReactionDisposer;
  readonly #nativeMcpConnections?: ReadonlySet<string>;

  constructor(
    readonly catalog: KernelToolCatalog,
    readonly connections: {
      readonly [connectionKey: string]: ConnectionSpec | undefined;
    },
    nativeMcpConnections?: ReadonlySet<string>,
  ) {
    super();
    this.#nativeMcpConnections = nativeMcpConnections;
    this.catalog.connectionHost = this;
    this.#keep = autorun(() => {
      bindMcpFaces(this.catalog, this.connectionFaces);
      void this.connectionEntries;
    });
  }

  @computed
  get connectionFaces(): ReadonlyMap<string, McpServerFace> {
    const faces = new Map<string, McpServerFace>();
    for (const [connectionKey, spec] of Object.entries(this.connections)) {
      if (spec == null || isPrivatePluginConnection(connectionKey)) continue;
      if (!isMcpDriver(spec.driver.abilityClaim)) continue;
      faces.set(connectionKey, mcpServerFace(connectionKey, spec));
    }
    return faces;
  }

  @computed
  get connectionEntries(): readonly CatalogEntry[] {
    const out: CatalogEntry[] = [];
    const takenBareNames = new Set<string>(this.catalog.packEntries.map((entry) => entry.wireName));
    for (const [connectionKey, spec] of Object.entries(this.connections)) {
      if (spec == null || isPrivatePluginConnection(connectionKey)) continue;
      if (!isMcpDriver(spec.driver.abilityClaim)) continue;
      const severity = mcpToolSeveritySettingOf(spec.configuration);
      const allowBare = this.#nativeMcpConnections?.has(connectionKey) === true;
      out.push(...entriesOf(connectionKey, discoverMcpConnectionTools(spec), severity, allowBare, takenBareNames));
    }
    return out;
  }

  protected override dispose(): void {
    this.#keep();
    if (this.catalog.connectionHost === this) {
      this.catalog.connectionHost = undefined;
      clearMcpFaces(this.catalog);
    }
  }
}
