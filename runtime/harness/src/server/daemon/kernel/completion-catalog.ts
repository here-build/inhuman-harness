/**
 * Kernel intern of completion connections so CLI `--model` can read live ids.
 * Shares the intern table with session `orchestrator.ensure`. Rejected:
 * intern via session `kv/set` — a remembered model/connection write lands
 * last-choice onto project and kernel while walking candidates.
 */
import { revalidationDemandOf, type ConnectionSpec } from "@inhuman.tools/harness-model/expectations";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import { liveModelsOf } from "@inhuman.tools/harness-scheme";
import type { ReactiveAwareness } from "@inhuman.tools/model";
import { action, comparer, reaction, type IReactionDisposer } from "mobx";

import { completionConnectionIds, type CredentialsStore } from "#harness/connections/index.js";
import type { ProductionRuntime } from "#harness/runtime/index.js";

import { rpcBadRequest, rpcInvariant } from "../../rpc/errors.js";
import { readConnectionSecrets, writeConnectionSecrets, type SecretsVaultPort } from "../../secrets.js";

export type CompletionCatalogHost = {
  readonly root: string;
  readonly secrets?: SecretsVaultPort;
  readonly runtime: ProductionRuntime;
  readonly runInContext?: <T>(fn: () => T) => T;
  readonly doc: {
    readonly awareness: ReactiveAwareness;
    readonly root: {
      readonly connections: Record<string, ConnectionSpec | undefined>;
    };
  };
};

function kernelSecrets(host: CompletionCatalogHost): CredentialsStore {
  if (host.secrets !== undefined) {
    const secrets = host.secrets;
    return {
      read: (id) => secrets.readConnectionSecrets(id),
      write: (id, bag) => secrets.writeConnectionSecrets(id, { ...bag }),
    };
  }
  return {
    read: (id) => readConnectionSecrets(host.root, id),
    write: (id, secrets) => writeConnectionSecrets(host.root, id, { ...secrets }),
  };
}

export interface CompletionCatalogProbeRow {
  readonly id: string;
  readonly models: ReturnType<typeof liveModelsOf>;
  readonly error: string;
}

export async function probeCompletionCatalog(
  host: CompletionCatalogHost,
  internOwner: object,
  id?: string,
): Promise<CompletionCatalogProbeRow[]> {
  const connections = host.doc.root.connections;
  let catalog: string[];
  try {
    catalog = completionConnectionIds(connections, id);
  } catch (error) {
    throw rpcBadRequest(error instanceof Error ? error.message : String(error));
  }
  const secrets = kernelSecrets(host);
  const runProbe = () =>
    Promise.all(
      catalog.map(async (key) => {
        const spec = connections[key];
        rpcInvariant(spec !== undefined, `unknown connection ${key}`, "NOT_FOUND");
        try {
          await host.runtime.internDiscovery(host.doc.root, internOwner, key, {
            secrets,
            awareness: host.doc.awareness,
          });
        } catch (error) {
          fail(`connect/models ${key}`, error);
          if (spec.error.trim() === "") {
            action(() => {
              spec.error = error instanceof Error ? error.message : String(error);
            })();
          }
        }
        return { id: key, models: liveModelsOf(spec), error: spec.error };
      }),
    );
  return host.runInContext !== undefined ? host.runInContext(runProbe) : runProbe();
}

/**
 * The model list only renders a completion connection once `live.models` is
 * non-empty, and it only publishes demand for rows it renders. A just-adopted
 * connection therefore never becomes looked-at, and its catalog stays empty.
 * Warm it after the row and its secrets are on disk, and again at boot for
 * rows adopted by an older process.
 */
function isAuxiliaryConnection(spec: ConnectionSpec): boolean {
  const can = spec.driver.abilityClaim;
  return !can.includes("completion") && (can.includes("embedding") || can.includes("decision"));
}

function warmAuxiliaryConnection(host: CompletionCatalogHost, internOwner: object, id: string): void {
  const secrets = kernelSecrets(host);
  const runAux = () =>
    host.runtime
      .internDiscovery(host.doc.root, internOwner, id, {
        secrets,
        awareness: host.doc.awareness,
      })
      .catch((error: unknown) => fail(`connect/auxiliary ${id}`, error));
  void (host.runInContext !== undefined ? host.runInContext(runAux) : runAux());
}

export function warmCompletionCatalog(host: CompletionCatalogHost, internOwner: object, id?: string): void {
  if (id !== undefined) {
    const spec = host.doc.root.connections[id];
    if (spec == null || spec.configuration.enabled === false) {
      return;
    }
    if (!spec.driver.abilityClaim.includes("completion")) {
      if (isAuxiliaryConnection(spec)) warmAuxiliaryConnection(host, internOwner, id);
      return;
    }
    void probeCompletionCatalog(host, internOwner, id);
    return;
  }
  void probeCompletionCatalog(host, internOwner);
  // Auxiliary connections intern at boot so local-ml resumes its background
  // weights download after a daemon restart without waiting for first embed.
  for (const [key, spec] of Object.entries(host.doc.root.connections)) {
    if (spec == null || spec.configuration.enabled === false) continue;
    if (isAuxiliaryConnection(spec)) warmAuxiliaryConnection(host, internOwner, key);
  }
}

/**
 * A completion connection a client is looking at (a picker, `/connect`) is
 * interned, so its catalog and account poll before any turn names it.
 */
export function internLookedAt(host: CompletionCatalogHost, internOwner: object): IReactionDisposer {
  return reaction(
    () =>
      completionConnectionIds(host.doc.root.connections).filter(
        (id) => revalidationDemandOf(host.doc.awareness, { kind: "connection", id }) !== "none",
      ),
    (ids) => {
      for (const id of ids) void probeCompletionCatalog(host, internOwner, id);
    },
    { equals: comparer.structural, fireImmediately: true },
  );
}
