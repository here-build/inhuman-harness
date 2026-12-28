/**
 * `--connection` / `--model` resolve against live completion catalogs.
 * Session apply uses `runtime.sessions.patchSettings`. Unsupported verbs crash
 * before the daemon work they would otherwise start.
 */
import type { ConnectionSpec } from "@inhuman.tools/harness-model/expectations";
import type { ConnectionRow as DbConnectionRow } from "@inhuman.tools/harness-contract/schema";
import type { RuntimeContract } from "@inhuman.tools/rpc/runtime";
import { LiveShape } from "@inhuman.tools/scope-plane";
import { when } from "mobx";

import type { KernelHandle, PlaneClient } from "../client.js";

/** Same ceiling as scheme_repl inventory enumerate — do not dump OpenRouter. */
const MODEL_LIST_MAX = 12;
const LANE_SYNC_TIMEOUT_MS = 5_000;
const REFRESH_SETTLE_MS = 50;

export type CliAgentFlags = {
  readonly connection?: string;
  readonly model?: string;
};

export type ResolvedAgent = {
  readonly connection: string;
  readonly model?: string;
};

export type ConnectionRow = {
  readonly id: string;
  readonly name: string;
  readonly driver: string;
  readonly abilityClaim: readonly string[];
  readonly enabled: boolean;
};

export type CompletionCatalogRow = {
  readonly id: string;
  readonly models: readonly string[];
  readonly error: string;
};

export type ResolveAgentInput = {
  readonly flags: CliAgentFlags;
  readonly connections: readonly ConnectionRow[];
  readonly catalogs?: readonly CompletionCatalogRow[];
};

export type ResolveAgentResult =
  { readonly ok: true; readonly agent: ResolvedAgent } | { readonly ok: false; readonly error: string };

export function hasCliAgentFlags(flags: CliAgentFlags): boolean {
  return nonempty(flags.connection) != null || nonempty(flags.model) != null;
}

export function unsupportedAgentFlagsError(surface: string): string {
  return [
    `--model and --connection are only valid for a session (TUI, --continue, eval, -p, or a .scm program).`,
    `\`${surface}\` does not select a model.`,
  ].join("\n");
}

export function resolveAgent(input: ResolveAgentInput): ResolveAgentResult {
  const wantedConnection = nonempty(input.flags.connection);
  const wantedModel = nonempty(input.flags.model);
  if (wantedConnection == null && wantedModel == null) {
    return { ok: true, agent: { connection: "" } };
  }

  const completion = input.connections.filter((row) => row.abilityClaim.includes("completion"));
  const enabledCompletion = completion.filter((row) => row.enabled);
  if (wantedConnection != null) {
    const row = input.connections.find((item) => item.id === wantedConnection);
    if (row == null) {
      return { ok: false, error: unknownConnectionError(wantedConnection, input.connections) };
    }
    if (!row.abilityClaim.includes("completion")) {
      return {
        ok: false,
        error: [
          `connection ${quote(wantedConnection)} is not a completion connection (${row.driver}).`,
          completionLine(enabledCompletion),
        ].join("\n"),
      };
    }
    if (!row.enabled) {
      return { ok: false, error: `connection ${quote(wantedConnection)} is disabled.` };
    }
  }

  if (wantedModel == null) {
    return { ok: true, agent: { connection: wantedConnection! } };
  }
  if (input.catalogs == null) {
    return {
      ok: true,
      agent:
        wantedConnection == null
          ? { connection: "", model: wantedModel }
          : { connection: wantedConnection, model: wantedModel },
    };
  }

  const catalogs = input.catalogs;
  if (wantedConnection != null) {
    const catalog = catalogs.find((row) => row.id === wantedConnection);
    if (catalog == null) {
      return {
        ok: false,
        error: `connection ${quote(wantedConnection)} did not return a model catalog.`,
      };
    }
    if (!catalog.models.includes(wantedModel)) {
      return { ok: false, error: missingOnConnectionError(wantedConnection, wantedModel, catalog) };
    }
    return { ok: true, agent: { connection: wantedConnection, model: wantedModel } };
  }

  const hits = catalogs.filter((row) => row.models.includes(wantedModel));
  if (hits.length === 1) {
    return { ok: true, agent: { connection: hits[0]!.id, model: wantedModel } };
  }
  if (hits.length > 1) {
    const names = hits.map((row) => row.id).sort();
    return {
      ok: false,
      error: [
        `model ${quote(wantedModel)} is available on multiple connections: ${names.join(", ")}.`,
        `Pass --connection to pick one.`,
      ].join("\n"),
    };
  }
  return { ok: false, error: missingAcrossError(wantedModel, catalogs, enabledCompletion) };
}

type ConnectionSnapshot = {
  readonly row: ConnectionRow;
  readonly models: readonly string[];
  readonly error: string;
};

export async function resolveCliAgent(handle: KernelHandle, flags: CliAgentFlags): Promise<ResolveAgentResult> {
  if (!hasCliAgentFlags(flags)) return { ok: true, agent: { connection: "" } };

  const shape = handle.provider.wsconnected
    ? new LiveShape<string, DbConnectionRow>("connections", {}, "connectionId", undefined, {
        subscribe: (frame, onDelta) =>
          handle.subscribeLane(
            {
              subscriptionId: frame.subscriptionId,
              lane: "connections",
              params: {},
              ...(frame.offset === undefined ? {} : { offset: frame.offset }),
            },
            onDelta,
          ),
      })
    : null;

  try {
    if (shape !== null) {
      await shape.ready(AbortSignal.timeout(LANE_SYNC_TIMEOUT_MS));
    }
    const readSnapshots = (): ConnectionSnapshot[] =>
      shape !== null ? snapshotsFromLane(shape.list) : snapshotsFromDoc(handle.doc.root.connections);

    const initial = readSnapshots();
    const preview = resolveAgent({
      flags,
      connections: initial.map((entry) => entry.row),
    });
    if (!preview.ok) return preview;
    if (nonempty(flags.model) == null) return preview;

    const wantedConnection = nonempty(flags.connection);
    const offsetBefore = shape?.offset ?? 0;
    if (wantedConnection !== undefined) {
      await handle.control.connections.refreshModels({ connectionId: wantedConnection });
    } else {
      await handle.control.connections.refreshAllModels({});
    }
    if (shape !== null && shape.offset === offsetBefore) {
      await waitForLaneUpdate(shape, offsetBefore, REFRESH_SETTLE_MS);
    }

    const updated = readSnapshots();
    const connections = updated.map((entry) => entry.row);
    const catalogs = updated
      .filter(
        (entry) =>
          entry.row.abilityClaim.includes("completion") &&
          entry.row.enabled &&
          (wantedConnection === undefined || entry.row.id === wantedConnection),
      )
      .sort((a, b) => a.row.id.localeCompare(b.row.id))
      .map((entry) => ({
        id: entry.row.id,
        models: entry.models,
        error: entry.error,
      }));
    return resolveAgent({ flags, connections, catalogs });
  } finally {
    shape?.dispose();
  }
}

export async function applyResolvedAgent(
  client: {
    readonly sessionId: string;
    readonly runtime: Pick<PlaneClient<RuntimeContract>, "sessions">;
  },
  agent: ResolvedAgent,
): Promise<void> {
  const connection = nonempty(agent.connection);
  const model = nonempty(agent.model);
  if (connection === undefined && model === undefined) return;
  await client.runtime.sessions.patchSettings({
    sessionId: client.sessionId,
    ...(connection === undefined ? {} : { connectionId: connection }),
    ...(model === undefined ? {} : { model }),
  });
}

async function waitForLaneUpdate(
  shape: LiveShape<string, DbConnectionRow>,
  offsetBefore: number,
  timeoutMs: number,
): Promise<void> {
  if (shape.offset !== offsetBefore) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dispose();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const dispose = when(() => shape.offset !== offsetBefore, finish);
  });
}

function parseStringArrayJson(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function snapshotsFromLane(rows: readonly DbConnectionRow[]): ConnectionSnapshot[] {
  const out: ConnectionSnapshot[] = [];
  for (const row of rows) {
    const id = row.connectionId.trim();
    if (id === "" || id.startsWith("__prv_")) continue;
    const enabledValue = row.enabled as unknown;
    const enabled = enabledValue !== false && enabledValue !== 0;
    const modelsError = row.modelsError.trim();
    const error = modelsError !== "" ? modelsError : row.error;
    out.push({
      row: {
        id,
        name: row.name || id,
        driver: row.driver,
        abilityClaim: parseStringArrayJson(row.abilityClaimJson),
        enabled,
      },
      models: parseStringArrayJson(row.modelsJson),
      error,
    });
  }
  return out;
}

function snapshotsFromDoc(connections: Readonly<Record<string, ConnectionSpec | undefined>>): ConnectionSnapshot[] {
  const out: ConnectionSnapshot[] = [];
  for (const [id, spec] of Object.entries(connections)) {
    if (spec == null || id === "" || id.startsWith("__prv_")) continue;
    const rawModels = spec.live.models;
    const rawModelsError = spec.live.modelsError;
    const modelsError = typeof rawModelsError === "string" ? rawModelsError.trim() : "";
    out.push({
      row: {
        id,
        name: spec.name || id,
        driver: spec.driver.name,
        abilityClaim: [...spec.driver.abilityClaim],
        enabled: spec.configuration.enabled !== false,
      },
      models: Array.isArray(rawModels) ? rawModels.map(String) : [],
      error: modelsError !== "" ? modelsError : spec.error,
    });
  }
  return out;
}

function unknownConnectionError(id: string, connections: readonly ConnectionRow[]): string {
  const completion = connections.filter((row) => row.abilityClaim.includes("completion") && row.enabled);
  const mcp = connections.filter(
    (row) => row.abilityClaim.includes("mcp") && !row.abilityClaim.includes("completion") && row.enabled,
  );
  const lines = [`unknown connection ${quote(id)}.`];
  if (connections.length === 0) {
    lines.push("No connections are configured.");
    return lines.join("\n");
  }
  lines.push(completionLine(completion));
  if (mcp.length > 0) {
    lines.push(`MCP connections: ${ids(mcp)}.`);
  }
  return lines.join("\n");
}

function missingOnConnectionError(connection: string, model: string, catalog: CompletionCatalogRow): string {
  const lines = [`model ${quote(model)} is not available on connection ${quote(connection)}.`];
  if (catalog.models.length === 0) {
    const status = catalog.error.trim() === "" ? "no models loaded" : catalog.error.trim();
    lines.push(`Connection ${quote(connection)} has no models (${status}).`);
    return lines.join("\n");
  }
  lines.push(`Models on ${connection}: ${formatModels(catalog.models)}.`);
  return lines.join("\n");
}

function missingAcrossError(
  model: string,
  catalogs: readonly CompletionCatalogRow[],
  completion: readonly ConnectionRow[],
): string {
  const lines = [`model ${quote(model)} was not found on any completion connection.`];
  if (catalogs.length === 0) {
    lines.push(completionLine(completion));
    return lines.join("\n");
  }
  const searched = catalogs.map((row) => {
    const models = row.models.length === 0 ? emptyCatalogNote(row) : formatModels(row.models);
    return `${row.id} (${models})`;
  });
  lines.push(`Searched: ${searched.join("; ")}.`);
  return lines.join("\n");
}

function emptyCatalogNote(row: CompletionCatalogRow): string {
  return row.error.trim() === "" ? "no models loaded" : row.error.trim();
}

function completionLine(rows: readonly ConnectionRow[]): string {
  if (rows.length === 0) return "No completion connections are configured.";
  return `Completion connections: ${ids(rows)}.`;
}

function formatModels(models: readonly string[]): string {
  if (models.length <= MODEL_LIST_MAX) return models.join(", ");
  const shown = models.slice(0, MODEL_LIST_MAX);
  return `${shown.join(", ")}, and ${models.length - shown.length} more`;
}

function ids(rows: readonly ConnectionRow[]): string {
  return [...rows]
    .map((row) => row.id)
    .sort()
    .join(", ");
}

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? undefined : trimmed;
}

function quote(value: string): string {
  return JSON.stringify(value);
}
