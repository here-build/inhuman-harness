/**
 * Live `scheme_repl` tools[] description.
 *
 * Manifold law (arrival-manifold `buildCatalog`): world beat + derived slug
 * inventory + one signature line per bound tool. A cold model that never
 * calls cannot be taught by a door. Inventory names only bound slugs —
 * never capability kinds ("files", "repositories").
 *
 * Not the manifold renderer: kwargs `(server/tool :k v)` and "this is the
 * only tool" are the MCP-proxy world. Signatures come from `boundToolsOf`
 * (positional toolkit, pack symbols, `mcp/call`, `agent/*`).
 *
 * Completion faces: <12 live ids enumerate (prefix on the first only).
 * 12+ list operator recency, then "and N more".
 */
import { SCHEME_REPL_NAMING } from "@inhuman.tools/harness-model";
import { type CatalogRecipe, type KernelToolCatalog } from "@inhuman.tools/turn/catalog";
import dedent from "dedent";

import { AGENT_BRIEF_GUIDANCE, AGENT_STATUS_GUIDANCE } from "./agent-communication.js";
import { boundToolsOf } from "./bound-tools.js";
import type { SchemeReplFaces } from "./connection-models.js";

const HOST_SLUGS = new Set([
  "toolkit",
  "shell",
  "named-agents",
  "agent-comms",
  "web-search",
  "machine-runtime",
  "system-bots",
  "metadata",
  "scheme-repl",
]);
const MODEL_INVENTORY_ENUMERATE_MAX = 12;

const POSITIONAL_SIGNATURES: readonly (readonly [string, string])[] = [
  ["read_file", "(read_file path)"],
  ["list_dir", "(list_dir path)"],
  ["grep", "(grep pattern)"],
  ["glob", "(glob pattern)"],
  ["fff_search", "(fff_search query)"],
  ["write_file", "(write_file path contents)"],
  ["edit_file", "(edit_file path old new)"],
  ["shell", "(shell command)"],
  ["web_search", "(web_search query)"],
  ["web_extract", "(web_extract url)"],
];

const POSITIONAL_KWARG_EXAMPLES: readonly (readonly [string, string])[] = [
  ["read_file", "(read_file path :offset 2 :limit 10)"],
  ["list_dir", "(list_dir path :depth 2)"],
  ["grep", '(grep pattern :path "src" :glob "*.ts")'],
  ["write_file", "(write_file path contents :overwriteExisting #t)"],
  ["edit_file", "(edit_file path old new :replace_all #t)"],
  ["shell", '(shell command :cwd "bin" :timeoutMs 5000)'],
  ["web_search", "(web_search query :numResults 5)"],
  ["web_extract", "(web_extract url :charLimit 4000)"],
];

const FS_TOOL_NAMES = [
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "fff_search",
  "write_file",
  "edit_file",
  "shell",
] as const;

function namedAgentInventory(recipes: readonly CatalogRecipe[]): string {
  const rows = recipes.filter((recipe) => recipe.spec.description.trim() !== "");
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((recipe) => recipe.spec.name.length));
  return dedent`
    Bots — (bot/ask spec message) reuses the worker for this session; (agent/ask spec message) creates a disposable worker for that request. A schema is legal on (agent/ask spec message schema …) and on omitted-spec (bot/ask message schema), not on a standing named bot/ask.
    ${rows.map((recipe) => `${recipe.spec.name.padEnd(width)}  ${recipe.spec.description.trim()}`).join("\n")}
    (bot/ask message [schema]) omits spec for an anonymous worker this session reuses. agent/ask requires spec.
  `;
}

export { SCHEME_REPL_DISPLAY_NOTE } from "@inhuman.tools/scheme-program";

export function schemeReplDescription(catalog: KernelToolCatalog, faces?: SchemeReplFaces): string {
  const tools = boundToolsOf(catalog);
  const seen = new Set<string>();
  const slugs: string[] = [];
  for (const tool of tools.values()) {
    const slug = tool.slug.trim();
    if (slug === "" || HOST_SLUGS.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    slugs.push(slug);
  }
  const hasModuleLoader = faces?.hasModuleLoader === true;
  const hasFsTools = FS_TOOL_NAMES.some((name) => tools.has(name));
  const recipes = catalog.allRecipes();
  const recipeNames = new Set(recipes.map((recipe) => recipe.spec.name));
  const positionalSigs = POSITIONAL_SIGNATURES.filter(([name]) => tools.has(name)).map(([, sig]) => sig);
  const kwargExamples = POSITIONAL_KWARG_EXAMPLES.filter(([name]) => tools.has(name)).map(([, ex]) => ex);
  const dictTools = ["glob", "fff_search"].filter((name) => tools.has(name));
  const readonlySubjects = ["write_file", "edit_file", "shell"].filter((name) => tools.has(name));

  let models = "";
  if (faces != null && faces.connections.length > 0) {
    const usage = faces.modelsUsage;
    const ordered = [...faces.connections].sort((a, b) => {
      const aLarge = a.models.length >= MODEL_INVENTORY_ENUMERATE_MAX;
      const bLarge = b.models.length >= MODEL_INVENTORY_ENUMERATE_MAX;
      if (aLarge !== bLarge) return aLarge ? 1 : -1;
      return a.id.localeCompare(b.id);
    });
    const lines = ordered.map((face) => {
      if (face.models.length === 0) return face.id;
      if (face.models.length < MODEL_INVENTORY_ENUMERATE_MAX) {
        return `${face.id} — ${face.models.map((id, index) => (index === 0 ? `${face.id}/${id}` : `/${id}`)).join(", ")}`;
      }
      const live = new Set(face.models);
      const prefix = `${face.id}/`;
      const recent = Object.entries(usage)
        .flatMap(([key, at]) => {
          if (!key.startsWith(prefix)) return [];
          const model = key.slice(prefix.length);
          if (model === "" || !live.has(model)) return [];
          return [{ model, at: Number(at) }];
        })
        .sort((a, b) => b.at - a.at || a.model.localeCompare(b.model))
        .map((row) => row.model)
        .slice(0, MODEL_INVENTORY_ENUMERATE_MAX);
      const more = face.models.length - recent.length;
      const refs = recent.map((id) => `${face.id}/${id}`).join(", ");
      if (refs === "") return `${face.id} — ${face.id} and ${more} more`;
      if (more <= 0) return `${face.id} — ${refs}`;
      return `${face.id} — ${refs}, and ${more} more`;
    });
    const firstLarge = ordered.find((face) => face.models.length >= MODEL_INVENTORY_ENUMERATE_MAX);
    models = [
      "Available models:",
      ...lines,
      ...(firstLarge == null
        ? []
        : [
            `to get the list with names of all models available for a specific connection, use (connection/models '${firstLarge.id})`,
          ]),
    ].join("\n");
  }

  const examples: string[] = [];
  if (tools.has("glob") && recipeNames.has("quick-search")) {
    examples.push(
      '(map (lambda (path) (agent/ask \'quick-search (string-append "who imports " path))) (glob "src/**/*.ts"))',
    );
  }
  if (recipeNames.has("reviewer")) {
    examples.push('(bot/send \'reviewer "review the diff at HEAD")');
  }
  examples.push('(bot/ask "ok?" (dict :answer (s/enum "yes" "no")))');
  if (recipeNames.has("explore")) {
    examples.push('(agent/ask \'explore "how does auth start" :readonly #t :model "openai/chatgpt-5.6-luna")');
  }
  examples.push("(mcp/call 'mail 'search :q \"inbox\")", "(mcp/call 'mail 'search (dict :q \"inbox\"))");
  if (tools.has("write_file")) {
    examples.push('(write_file "notes.md" "# notes" :overwriteExisting #t)');
  } else if (tools.has("web_search")) {
    examples.push('(web_search "query" :numResults 5)');
  }

  return dedent`
  Evaluate a sandboxed Scheme program once in \`${SCHEME_REPL_NAMING.argName}\`.
  Multiple top-level forms run in one fresh scope (defines do not persist across calls).
  Do not wrap them in (begin …), (list …), or [] — those wrappers are spliced and each statement is returned as its own result.
  Scheme evaluation is synchronous except when waiting for tool calls.
  No inner-call or time limit unless maxInternalCalls or timeoutMs is set.
  Use scheme_watch only for requested recurring monitoring, not for ordinary agent calls or background work.
  Autonomous host JSON tools cannot be called from Scheme.
  ${
    slugs.length === 0
      ? undefined
      : dedent`
          The functions below span: ${slugs.join(", ")}.
          A task that mentions resources you have not seen in this conversation may be reachable through them — explore with these functions before asking the user.
        `
  }
  ${positionalSigs.length > 0 ? `Toolkit functions take positional arguments: ${positionalSigs.join(", ")}.` : undefined}
  ${kwargExamples.length > 0 ? `Closed toolkit optionals are Arrival kwargs after the positionals: ${kwargExamples.join(", ")}.` : undefined}
  ${
    dictTools.length > 0
      ? `${dictTools.join(" / ")} take an optional trailing dict instead: (${dictTools[0]} ${dictTools[0] === "fff_search" ? '"notes"' : "pattern"} {cwd: "src"}).`
      : undefined
  }
  MCP: (mcp/call 'connection 'tool :k v …) or a final dict — unknown keys must survive.
  (tool/describe 'name) or (tool/describe 'connection 'tool) returns a tool's description and JSON parameter schema without calling it.
  ${tools.has("write_file") ? "Replacing an existing file needs (write_file path contents :overwriteExisting #t)." : undefined}
  ${
    hasModuleLoader
      ? [
          tools.has("read_file")
            ? "(require path) and (load path) are the same: they read a workspace file through the program loader, not read_file."
            : "(require path) and (load path) are the same: they read a workspace module through the program loader.",
          ".scm spills defines into this run.",
          ".json / .yaml return data.",
          ".prompt returns a callable.",
        ].join("\n")
      : undefined
  }
  ${hasModuleLoader || hasFsTools ? "Relative paths jail at the project root." : undefined}
  Catalog symbols take :key value kwargs or a trailing dict; the live catalog lists their signatures.
  (update_metadata title [description]) records this turn's session-list label. A keyword tail or one dict carries the same fields.
  Bots: (bot/send spec message) waits until the standing bot responds or finishes without a response; the latter returns no value.
  (bot/ask spec message :readonly) waits for a standing bot's response. (bot/ask message [schema] :readonly) omits spec for an anonymous worker this session reuses. A schema is legal on (agent/ask spec message schema …) and on omitted-spec (bot/ask message schema), not on a standing named bot/ask.
  :readonly removes ${readonlySubjects.length > 0 ? `${readonlySubjects.join(", ")}, and ` : ""}write-class MCP tools; it is not a guarantee against all mutations.
  (agent/call spec message :model :description) and (agent/ask spec message [schema] :readonly :model :description) create a new disposable worker for each call. Spec is required; keywords follow the message, not a trailing dict. Schema is positional after the message. Supply :description as one concise sentence describing the delegated task: this is the parent's retained record. The full brief and spawn source are immediately omitted from future parent model context, while remaining stored for worker execution and human inspection. Without :description, a bounded first sentence is used.
  (agent/log target :offset :length) reads an owned worker's status and execution log, paged (target may be workerSessionId, agent:<id>, job:<id>#log, toolCallId, or unique spec).
  (agent/continue target [message] [schema] :readonly :model :description) awaits an already-running owned worker or continues that worker's session with preserved history. Omit message to wait on or resume an interrupted worker; pass message to send a follow-up turn.
  When scheme_repl hits timeoutMs, started workers stay running in the background while completed inner call results remain readable through context_recall.
  :model is "connection/model" and pins that worker's completion wire.
  (connection/models connection) lists live model ids on that connection.
  ${AGENT_BRIEF_GUIDANCE}
  ${AGENT_STATUS_GUIDANCE}
  (agent/message target message) delivers without waiting for a response.
  Finish a worker request with the agent__respond JSON tool, not (agent/respond); (agent/void id) still voids a send.
  Ask requires a response and rejects void.
  (agent/notify id message) sends an update without completing the request.
  Response schemas are Arrival s/* tags: (s/enum …), (s/string), (s/object (s/field …)), and the rest of that vocabulary.
  (self/notify message) sends an update without completing execution.
  Updates from a background program arrive as notifications in the conversation; when running inside a worker request, updates are attached to that request.
  Results are values — nest and compose in one program instead of round-tripping.
  Errors explain the expected form.
  In a single execution, later top-level forms still run after an error.
  Independent inner calls inside \`map\` run together; send/ask calls that reuse the same worker run sequentially on that worker.
  ${namedAgentInventory(recipes)}
  ${models}
  Examples:${"" /*examples are needed to both show model that it's real scheme, and not quazi-language, and to explain on the symbol usage patterns*/}
  ${examples.join("\n")}

  ${[...tools.values()].map((tool) => tool.signature().signatureText).join("\n")}`;
}
