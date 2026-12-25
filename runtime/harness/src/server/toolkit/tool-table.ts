/**
 * Product catalog adapter.
 *
 * The table, recipes, source identity, and instance scope live in
 * `@inhuman.tools/harness-tool-catalog`. This module seeds the host roster,
 * session views, and private MCP lookup. Two kernel catalogs with the same
 * workspace path do not share overlay tables.
 */
import { invariant } from "@inhuman.tools/error-with-invariant";
import { asSystemPrompt, prompt, type SystemPrompt } from "@inhuman.tools/harness-commons";
import { AGENT_VOID, AskAgentSpec, mcpToolListHas, mcpToolListStamp, SessionRoot } from "@inhuman.tools/harness-model";
import { action, observable } from "mobx";

import type { McpListedTool } from "#harness/providers/mcp/index.js";
import { botMcpAllows, mcpFaceOf, privateMcpCatalogEntries } from "#harness/runtime/index.js";
import {
  KernelToolCatalog as CatalogTable,
  behaviorEntriesOf,
  catalogOf,
  type CatalogEntry,
  type CatalogRecipe,
  type WorkerToolHost,
} from "#harness/tool-catalog/index.js";
import { workerToolAllowed } from "#harness/tool-runtime/index.js";

import { mergePluginInstallState, type InstalledPluginRecord, type PluginInstallState } from "./plugin-registry.js";
import { SYSTEM_ENTRIES, SYSTEM_PLUGIN_NAMES } from "../system-plugins/index.js";

const PRODUCT_TOOLS_ADDENDUM: SystemPrompt = prompt.system`
  You have real tools. Call them through the API tool-calling interface — never print fake tool JSON or narrate a function call in message text.
  JSON tools are write_file, edit_file, shell, scheme_repl, scheme_watch, update_metadata, context_need, task__create, task__start, task__drop, task__after, task__validate.
  Plugin tools appear in the live catalog. Everything else is inside scheme_repl — its description is the live catalog.
  Writes, edits, and shell go through policy. A call can come back refused — that is an answer, not a transport error.
  Policy prohibit: do not bypass; ask the user to do it if it is crucial. Classifier dangerous: ask the user to confirm. User refuse: do not repeat that call.
  File paths resolve from the project root, not /.
  context_need requests working context and history to retain for the next stretch — do not wait for a result.
  After the tools you need have answered, reply to the user in prose.
  An open worker call does not close with prose. Close it with the agent__respond JSON tool — not as assistant text.`;

export const DEFAULT_PRODUCT_TOOLS_ADDENDUM = PRODUCT_TOOLS_ADDENDUM;

const STANDARD_JSON_TOOLS = [
  "write_file",
  "edit_file",
  "shell",
  "scheme_repl",
  "scheme_watch",
  "update_metadata",
  "context_need",
  "task__create",
  "task__start",
  "task__drop",
  "task__after",
  "task__validate",
] as const;

/** Build the tools addendum matching the active catalog dynamically from live entries. */
export function buildProductToolsAddendum(catalog: CatalogTable): SystemPrompt {
  const entries = catalog.catalogEntries();
  const hasReadFile = catalog.catalogEntry("read_file") != null;
  const hasWriteFile = catalog.catalogEntry("write_file") != null;
  const hasEditFile = catalog.catalogEntry("edit_file") != null;
  const hasShell = catalog.catalogEntry("shell") != null;
  const hasFsTool =
    hasReadFile ||
    hasWriteFile ||
    hasEditFile ||
    catalog.catalogEntry("list_dir") != null ||
    catalog.catalogEntry("grep") != null ||
    catalog.catalogEntry("glob") != null ||
    catalog.catalogEntry("fff_search") != null;
  const hasPolicyTools = entries.some((entry) => entry.class === "write" || entry.class === "effect");
  const liveJsonTools = new Set(
    entries
      .filter(
        (entry) =>
          (entry.representation === "tool" || entry.representation === "both") && entry.wireName !== "agent__respond",
      )
      .map((entry) => entry.wireName),
  );
  const canonicalJsonTools = STANDARD_JSON_TOOLS.filter((name) => liveJsonTools.has(name));
  const canonicalSet = new Set<string>(STANDARD_JSON_TOOLS);
  const customJsonTools = [...liveJsonTools].filter((name) => !canonicalSet.has(name)).sort();
  const jsonTools = [...canonicalJsonTools, ...customJsonTools];
  const hasSchemeRepl = liveJsonTools.has("scheme_repl") || catalog.catalogEntry("scheme_repl") != null;
  const hasAnyTool = entries.length > 0;
  const lines = [
    ...(hasAnyTool
      ? [
          "You have real tools. Call them through the API tool-calling interface — never print fake tool JSON or narrate a function call in message text.",
        ]
      : []),
    ...(jsonTools.length > 0 ? [`JSON tools are ${jsonTools.join(", ")}.`] : []),
    ...(hasSchemeRepl
      ? [
          "Plugin tools appear in the live catalog. Everything else is inside scheme_repl — its description is the live catalog.",
        ]
      : hasAnyTool
        ? ["Available tools appear in the live catalog."]
        : []),
  ];
  const policySubjects: string[] = [];
  if (hasWriteFile) policySubjects.push("writes");
  if (hasEditFile) policySubjects.push("edits");
  if (hasShell) policySubjects.push("shell");
  if (hasPolicyTools) {
    if (policySubjects.length > 0) {
      const subjectLine =
        policySubjects.length === 1 && hasShell
          ? "Shell calls"
          : policySubjects
              .map((word, index) => (index === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word))
              .reduce((acc, word, index, all) =>
                index === 0
                  ? word
                  : index === all.length - 1
                    ? `${all.length === 2 ? `${acc} and ` : `${acc}, and `}${word}`
                    : `${acc}, ${word}`,
              );
      lines.push(
        `${subjectLine} go through policy. A call can come back refused — that is an answer, not a transport error.`,
      );
    } else {
      lines.push("Policy-governed calls can come back refused — that is an answer, not a transport error.");
    }
    lines.push(
      "Policy prohibit: do not bypass; ask the user to do it if it is crucial. Classifier dangerous: ask the user to confirm. User refuse: do not repeat that call.",
    );
  }
  if (hasFsTool) {
    lines.push("File paths resolve from the project root, not /.");
  }
  if (liveJsonTools.has("context_need") || catalog.catalogEntry("context_need") != null) {
    lines.push(
      "context_need requests working context and history to retain for the next stretch — do not wait for a result.",
    );
  }
  lines.push("After the tools you need have answered, reply to the user in prose.");
  if (hasAnyTool) {
    lines.push(
      "An open worker call does not close with prose. Close it with the agent__respond JSON tool — not as assistant text.",
    );
  }
  return asSystemPrompt(lines.join("\n"));
}

export class KernelToolCatalog extends CatalogTable {
  @observable.ref
  accessor pluginInstall: PluginInstallState = mergePluginInstallState([]);

  #runtimePackEntries: readonly CatalogEntry[] = [];
  #runtimeInstallRecords: readonly InstalledPluginRecord[] = [];
  #packInstallRecords: readonly InstalledPluginRecord[] = [];
  #jsPackEntries: readonly CatalogEntry[] = [];
  #abiPackEntries: readonly CatalogEntry[] = [];
  readonly #customPackOverrides = new Map<string, CatalogEntry>();
  #lastRebuiltByWire: Map<string, CatalogEntry> | null = null;
  #lastManagedAddendum: SystemPrompt = PRODUCT_TOOLS_ADDENDUM;

  constructor(source?: CatalogTable, permits?: (name: string) => boolean) {
    super(source, permits);
    if (!(source instanceof KernelToolCatalog)) this.workerHost = workerToolHostFor(this);
    this.TOOLS_SYSTEM_ADDENDUM = PRODUCT_TOOLS_ADDENDUM;
    if (source instanceof KernelToolCatalog) {
      this.pluginInstall = source.pluginInstall;
      this.TOOLS_SYSTEM_ADDENDUM = source.TOOLS_SYSTEM_ADDENDUM;
      this.#lastManagedAddendum = source.#lastManagedAddendum;
      if (permits !== undefined && source.hasManagedAddendum()) {
        this.refreshManagedAddendum();
      }
    } else if (source == null) {
      this.packEntries = [...SYSTEM_ENTRIES];
      this.#recordLastRebuilt();
      this.compiledRecipes = [];
      this.pluginInstall = mergePluginInstallState([]);
      this.refreshManagedAddendum();
    }
  }

  #recordLastRebuilt(): void {
    const map = new Map<string, CatalogEntry>();
    for (const entry of this.packEntries) map.set(entry.wireName, entry);
    this.#lastRebuiltByWire = map;
  }

  #captureExternalPackOverrides(): void {
    if (this.#lastRebuiltByWire === null) return;
    for (const entry of this.packEntries) {
      if (this.#lastRebuiltByWire.get(entry.wireName) !== entry) {
        this.#customPackOverrides.set(entry.wireName, entry);
      }
    }
  }

  #rebuildPackEntries(): void {
    this.#captureExternalPackOverrides();
    const managed = this.hasManagedAddendum();
    const byWire = new Map<string, CatalogEntry>();
    for (const entry of SYSTEM_ENTRIES) byWire.set(entry.wireName, entry);
    for (const entry of this.#runtimePackEntries) byWire.set(entry.wireName, entry);
    for (const entry of this.#jsPackEntries) byWire.set(entry.wireName, entry);
    for (const entry of this.#abiPackEntries) byWire.set(entry.wireName, entry);
    for (const [wireName, entry] of this.#customPackOverrides) byWire.set(wireName, entry);
    super.replacePack([...byWire.values()]);
    this.#recordLastRebuilt();
    if (managed) {
      this.refreshManagedAddendum();
    }
  }

  hasManagedAddendum(): boolean {
    return this.TOOLS_SYSTEM_ADDENDUM === this.#lastManagedAddendum;
  }

  refreshManagedAddendum(): void {
    const next = buildProductToolsAddendum(this);
    this.#lastManagedAddendum = next;
    this.TOOLS_SYSTEM_ADDENDUM = next;
  }

  get runtimeInstallRecords(): readonly InstalledPluginRecord[] {
    return this.#runtimeInstallRecords;
  }

  #rebuildPluginInstall(): void {
    const state = mergePluginInstallState([...this.#runtimeInstallRecords, ...this.#packInstallRecords]);
    super.replaceCompiledPlugins(state);
    this.pluginInstall = state;
  }

  @action
  syncHostAndRuntimePlugins(
    _runtimePluginNames: ReadonlySet<string>,
    runtimeEntries: readonly CatalogEntry[],
    runtimeInstallRecords: readonly InstalledPluginRecord[] = [],
  ): void {
    this.#runtimePackEntries = [...runtimeEntries];
    this.#runtimeInstallRecords = [...runtimeInstallRecords];
    this.#rebuildPluginInstall();
    this.#rebuildPackEntries();
  }

  @action
  replacePackInstalledRecords(records: readonly InstalledPluginRecord[]): void {
    this.#packInstallRecords = [...records];
    this.#rebuildPluginInstall();
  }

  @action
  replaceProjectPack(entries: readonly CatalogEntry[]): void {
    const managed = this.hasManagedAddendum();
    this.projectPackEntries = [...entries];
    if (managed) {
      this.refreshManagedAddendum();
    }
  }

  @action
  override replaceCompiledPlugins(state: PluginInstallState): void {
    super.replaceCompiledPlugins(state);
    this.pluginInstall = state;
  }

  @action
  override replacePack(entries: readonly CatalogEntry[]): void {
    for (const entry of entries) {
      invariant(entry.source.kind === "pack", `replacePack: entry ${entry.wireName} has kind ${entry.source.kind}`);
      invariant(
        !SYSTEM_PLUGIN_NAMES.has(entry.source.pluginName),
        `replacePack: ${entry.wireName} is a host plugin; those are seeded, not replaced`,
      );
    }
    this.#jsPackEntries = [...entries];
    this.#rebuildPackEntries();
  }

  @action
  replaceAbiPack(entries: readonly CatalogEntry[]): void {
    for (const entry of entries) {
      invariant(entry.source.kind === "pack", `replaceAbiPack: entry ${entry.wireName} has kind ${entry.source.kind}`);
      invariant(
        !SYSTEM_PLUGIN_NAMES.has(entry.source.pluginName),
        `replaceAbiPack: ${entry.wireName} is a host plugin; those are seeded, not replaced`,
      );
    }
    this.#abiPackEntries = [...entries];
    this.#rebuildPackEntries();
  }

  override view(permits?: (name: string) => boolean): KernelToolCatalog {
    return new KernelToolCatalog(this, permits);
  }
}

type PrivateMcpHost = {
  readonly listedToolsByConnection: Readonly<Record<string, readonly McpListedTool[]>>;
};

const privateMcpHostsByCatalog = new WeakMap<CatalogTable, Map<string, PrivateMcpHost>>();

export function bindProjectPrivateMcpHost(catalog: CatalogTable, workspacePath: string, host: PrivateMcpHost): void {
  let byPath = privateMcpHostsByCatalog.get(catalog);
  if (byPath == null) {
    byPath = new Map();
    privateMcpHostsByCatalog.set(catalog, byPath);
  }
  byPath.set(workspacePath, host);
}

export function unbindProjectPrivateMcpHost(catalog: CatalogTable, workspacePath: string): void {
  privateMcpHostsByCatalog.get(catalog)?.delete(workspacePath);
}

function privateMcpHostOf(catalog: CatalogTable, workspacePath: string | undefined): PrivateMcpHost | undefined {
  if (workspacePath == null || workspacePath === "") return undefined;
  return privateMcpHostsByCatalog.get(catalog)?.get(workspacePath);
}

export function bindProjectRecipes(
  catalog: KernelToolCatalog,
  workspacePath: string,
  recipes: readonly CatalogRecipe[],
): void {
  catalog.bindProjectRecipes(workspacePath, recipes);
}

export function unbindProjectRecipes(catalog: KernelToolCatalog, workspacePath: string): void {
  catalog.unbindProjectRecipes(workspacePath);
}

export function sessionCatalog(root: object | undefined | null): KernelToolCatalog | undefined {
  if (root == null) return undefined;
  const catalog = catalogOf(root);
  if (catalog == null) return undefined;
  const product = catalog instanceof KernelToolCatalog ? catalog : new KernelToolCatalog(catalog);
  const sessionRoot = root instanceof SessionRoot ? root : undefined;
  const spec = sessionRoot?.agent.spec;
  const recipeName = spec?.name ?? "";
  const blocked = sessionRoot != null && mcpToolListStamp(sessionRoot.toolBlocklist) !== "";
  const overlay = product.projectRecipesOf(sessionRoot?.path);
  const behavior = behaviorEntriesOf(root);
  const privateHost = sessionRoot == null ? undefined : privateMcpHostOf(product, sessionRoot.path);

  if (spec instanceof AskAgentSpec && spec.inheritCallerTools) {
    const view = product.view((wire) => {
      if (wire === AGENT_VOID && spec.voidLegal === false) return false;
      return !sessionBlocksWire(root, product, wire);
    });
    view.projectRecipes = [...overlay];
    view.behaviorEntries = [...behavior];
    return view;
  }
  if (spec instanceof AskAgentSpec) {
    const view = product.view((wire) => {
      if (!workerToolAllowed(product, spec.name, wire, sessionRoot)) return false;
      return !sessionBlocksWire(root, product, wire);
    });
    if (spec.name !== "" && privateHost != null && sessionRoot != null) {
      view.privateWorkerEntries = [
        ...privateMcpCatalogEntries(
          product.pluginInstall,
          sessionRoot.path,
          spec.name,
          privateHost.listedToolsByConnection,
        ),
      ];
    }
    view.projectRecipes = [...overlay];
    view.behaviorEntries = [...behavior];
    return view;
  }
  if (recipeName === "" && !blocked && overlay.length === 0 && behavior.length === 0) return product;
  const view = product.view((wire) => {
    if (recipeName !== "" && !workerToolAllowed(product, recipeName, wire, sessionRoot)) return false;
    return !sessionBlocksWire(root, product, wire);
  });
  if (recipeName !== "" && privateHost != null && sessionRoot != null) {
    view.privateWorkerEntries = [
      ...privateMcpCatalogEntries(
        product.pluginInstall,
        sessionRoot.path,
        recipeName,
        privateHost.listedToolsByConnection,
      ),
    ];
  }
  view.projectRecipes = [...overlay];
  view.behaviorEntries = [...behavior];
  return view;
}

function sessionBlocksWire(root: object, catalog: KernelToolCatalog, wire: string): boolean {
  if (!(root instanceof SessionRoot)) return false;
  const entry = catalog.catalogEntry(wire);
  if (entry?.source.kind !== "connection") return false;
  return mcpToolListHas(root.toolBlocklist, entry.source.connectionKey, entry.source.serverToolName);
}

/** Bot-granted MCP and private plugin MCP: the host's half of the worker tool ceiling. */
function workerToolHostFor(kernel: CatalogTable): WorkerToolHost {
  return {
    recipeGrantsWire: (catalog, spec, wire, projectPath) => {
      if (spec.tools.includes(wire)) return true;
      const entry = (catalog as CatalogTable).catalogEntry(wire);
      if (entry?.source.kind !== "connection") return false;
      const face = mcpFaceOf(kernel, entry.source.connectionKey);
      if (face == null) return false;
      return botMcpAllows(spec, face, entry.source.serverToolName, projectPath);
    },
    privateWireAllowed: (recipeName, wire, sessionRoot) => {
      if (!(sessionRoot instanceof SessionRoot)) return false;
      const host = privateMcpHostOf(kernel, sessionRoot.path);
      if (host == null) return false;
      const install = (kernel as KernelToolCatalog).pluginInstall;
      return privateMcpCatalogEntries(install, sessionRoot.path, recipeName, host.listedToolsByConnection).some(
        (row) => row.wireName === wire,
      );
    },
  };
}

export { workerToolAllowed } from "#harness/tool-runtime/index.js";
