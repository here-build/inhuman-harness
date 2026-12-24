import { DefaultedMap } from "@here.build/collections";
import { invariant } from "@inhuman.tools/error-with-invariant";
import { DisposableClass } from "@inhuman.tools/harness-commons";
import { action, autorun, comparer, observable, type IReactionDisposer, reaction, toJS } from "mobx";

import {
  acquireConnection,
  releaseConnection,
} from "./kernel-intern.js";
import { ExpectationActor } from "../driver/ExpectationActor.js";
import {
  type ConnectionSecretsView,
  type DriverConnectionClass,
  extraLiveFromState,
  isDriverConnectionClass,
  type ExpectationDriver,
} from "../driver/ExpectationDriver.js";
import { DriverSpec } from "../shared/models/DriverSpec.js";
import { WorkContainer, walkWork } from "../shared/models/WorkContainer.js";
import { type AnyWorkExpectation, WorkExpectation, isTreeOrphan } from "../shared/models/WorkExpectation.js";
import { type KernelDocument, type SessionDocument } from "../shared/types.js";

/**
 * Seam: session work graph → honor (WorkExpectation) and kernel-interned driver connections.
 *
 * Honor is reachable WorkExpectation → handle. Unstarted cancel writes the durable
 * ending here and must not poke `ensure` — MCP: an unstarted tool must not
 * spin the server. Do not call `Actor.complete` — unstarted Work has no
 * Actor. `handle` is not the sealer. A sealed parent is not honored (the
 * child is already ending in the agentic runtime, or must not start).
 *
 * INTERN TABLE IS NOT AN ATOM. `#connections` is a plain Map of kernel-interned
 * instances (one live driver per kernel connection id). Honor re-enters by
 * reading catalog `spec.readyState` and, once minted, `instance.readyState`.
 * `handle` only when `ready`.
 *
 * A rejected ensure/load memo IS the sticky failure (no hot loop).
 *
 * Honor does not start in the constructor. Call {@link activate} after replicas
 * are pinned and recovery ran.
 *
 * Tool/Job execution is driven explicitly by `RoundPipeline` / host `executeJob`,
 * not via reactive `registerExecutor` autoruns.
 *
 * Import discipline: this module does not import harness or the session document.
 */
export abstract class Orchestrator<
  K extends KernelDocument = KernelDocument,
  S extends SessionDocument = SessionDocument,
> extends DisposableClass {
  #admissionStopped = false;
  readonly #activated = observable.box(false);
  readonly #disposeWork: () => void;
  /** Disposed with the orchestrator — a dead session must not keep writing the live kernel catalog. */
  readonly #mirrorDisposers: IReactionDisposer[] = [];
  /**
   * Origin-dispatched expectation skip. Lives here, not on the session subclass:
   * honor used to run during `super()`, and subclass fields are unassigned
   * then (JS). A child WeakSet made `shouldHonor` throw `undefined.has`.
   */
  protected readonly originCompletions = new WeakSet<WorkExpectation>();

  constructor(
    public readonly kernel: K,
    public readonly session: S,
  ) {
    super();
    this.#mirrorDisposers.push(
      autorun(() => {
        if (!this.#activated.get() || !this.canApplyResults) return;
        for (const name of Object.keys(this.drivers)) {
          // Driver discovery is intentionally eager so the kernel catalog can
          // expose class-side offers and live facts before a connection is
          // ensured. A session may not be able to load every driver in a
          // shared kernel, so consume a rejected discovery promise here; the
          // driver spec already carries the failure for interested readers.
          void this.#classes.get(name).catch(() => {});
        }
      }),
    );
    this.#disposeWork = autorun(() => {
      if (!this.#activated.get() || !this.canApplyResults) return;
      for (const node of collectReachable(this.session.root, this.session)) {
        if (node.isDone || isTreeOrphan(node)) continue;
        if (!this.shouldHonor(node)) continue;
        const spec = this.connections[node.connectionId];
        if (spec === undefined) continue;
        void spec.readyState;
        const instance = this.#connections.get(node.connectionId);
        if (instance !== undefined) {
          if (instance.readyState === "ready") instance.handle(node);
          continue;
        }
        invariant(Object.hasOwn(this.connections, node.connectionId), `unknown connection ${node.connectionId}`);
        void this.ensure(node.connectionId);
      }
    });
  }

  protected get canApplyResults(): boolean {
    return !this.disposed;
  }

  readonly #connections = new Map<string, ExpectationDriver>();
  readonly #classes = new DefaultedMap<string, Promise<DriverConnectionClass>>(this.#loadDriverClass.bind(this));
  readonly #ensured = new DefaultedMap<string, Promise<ExpectationDriver>>(this.#ensureConnection.bind(this));

  abstract loadDriverModule(driver: DriverSpec): Promise<DriverConnectionClass>;

  /**
   * Honor still `handle`s leftover attach expectations. Origin-dispatched completions
   * return false (PR4). Default true unless the node is in {@link originCompletions}.
   */
  protected shouldHonor(node: WorkExpectation): boolean {
    return !this.originCompletions.has(node);
  }

  /** Process-local. Secrets are never a document field. */
  protected connectionSecrets(_connectionId: string): ConnectionSecretsView {
    return { get: () => undefined };
  }

  /** After bootstrap, before ensure settles. The session host binds the settings writer here. */
  protected attachConnection(_connectionId: string, _instance: ExpectationDriver): void {}

  connectionOf(expectation: WorkExpectation): ExpectationDriver | undefined {
    return this.#connections.get(expectation.connectionId);
  }

  actorOf<T extends AnyWorkExpectation>(expectation: T): ExpectationActor<T> | undefined {
    const connection = this.connectionOf(expectation);
    if (!connection?.has(expectation)) return undefined;
    return connection.resolveExpectation(expectation);
  }

  #loadDriverClass(driverName: string): Promise<DriverConnectionClass> {
    return (async () => {
      // JS: subclass fields (SessionOrchestrator.sessionDaemon) are unassigned during super().
      await Promise.resolve();
      const driver = this.drivers[driverName];
      invariant(driver !== undefined, `unknown driver ${driverName}`);
      try {
        const cls = await this.loadDriverModule(driver);
        invariant(isDriverConnectionClass(cls), "loadDriverModule: result is not an ExpectationDriver class");
        // Occupancy is kernel-plane: interned connections outlive a session wrap.
        cls.awareness = this.kernel.awareness;
        cls.driverName = driverName;
        const spec = this.drivers[driverName];
        if (spec !== undefined) {
          spec.stampLoad({
            readyState: "ready",
            error: "",
            offersJson: JSON.stringify(cls.offers),
            live: extraLiveFromState(cls.state),
          });
          // Offers are class state a driver may keep fresh (local detection). The
          // reaction also holds the observation that wakes a lazy `cls.offers`.
          this.#mirrorDisposers.push(
            reaction(
              () => toJS(cls.offers),
              (offers) => {
                if (!this.disposed) spec.offers = offers;
              },
              { equals: comparer.structural },
            ),
          );
        }
        return cls;
      } catch (error) {
        const spec = this.drivers[driverName];
        if (spec !== undefined) spec.stampLoad({ readyState: "failed", error: String(error) });
        throw error;
      }
    })();
  }

  #ensureConnection(connectionId: string): Promise<ExpectationDriver> {
    const pending = (async () => {
      const driver = this.kernel.root.connections[connectionId]?.driver;
      invariant(driver !== undefined, `unknown driver for connection ${connectionId}`);
      const instance = await acquireConnection(this.kernel.root, this, connectionId, async () => {
        const cls = await this.#classes.get(driver.name);
        const minted = new cls(
          connectionId,
          // YAML: settings stamped onto the connection before ensure.
          this.kernel.root.connections[connectionId]?.configuration ?? {},
          this.connectionSecrets(connectionId),
        );
        action(() => {
          minted.awareness = this.kernel.awareness; // kernel occupancy, not session
        })();
        return minted;
      });
      action(() => {
        instance.awareness = this.kernel.awareness;
      })();
      this.#connections.set(connectionId, instance);
      await instance.ensureBootstrapStarted();
      this.attachConnection(connectionId, instance);
      return instance;
    })();
    void pending.then(undefined, () => {});
    return pending;
  }

  ensure(connectionId: string): Promise<ExpectationDriver> {
    return this.#ensured.get(connectionId);
  }

  /** True once the connection memo has been poked — without poking it. */
  protected isEnsured(connectionId: string): boolean {
    return this.#ensured.has(connectionId);
  }

  /** Intern-owner remint. Deletes the sticky `#ensured` memo. */
  forgetConnection(id: string): void {
    this.#ensured.delete(id);
    this.#connections.delete(id);
    releaseConnection(this.kernel.root, this, id);
  }

  /** True after {@link activate}; constructor does not honor. */
  get activated(): boolean {
    return this.#activated.get();
  }

  /**
   * Start honor and driver discovery. Idempotent. No-op after
   * park/dispose — those already stopped admission.
   */
  activate(): void {
    if (this.disposed || this.#admissionStopped) return;
    action(() => {
      this.#activated.set(true);
    })();
  }

  /**
   * Stop honor and new claim. Live connections stay — park waits for
   * dispatched work before {@link Symbol.dispose} releases them.
   */
  protected stopAdmission(): void {
    if (this.#admissionStopped) return;
    this.#admissionStopped = true;
    this.#disposeWork();
  }

  protected override dispose(): void {
    this.stopAdmission();
    for (const id of this.#connections.keys()) releaseConnection(this.kernel.root, this, id);
    this.#connections.clear();
    for (const dispose of this.#mirrorDisposers.splice(0)) dispose();
  }

  get drivers() {
    return this.kernel.root.drivers;
  }

  get connections() {
    return this.kernel.root.connections;
  }
}

function collectReachable(root: unknown, session?: SessionDocument): Set<WorkExpectation> {
  if (!(root instanceof WorkContainer)) return new Set();
  const found = new Set<WorkExpectation>();
  for (const node of walkWork(root)) {
    if (session && typeof session.registerNode === "function") {
      session.registerNode(node);
    }
    if (node instanceof WorkExpectation) found.add(node);
  }
  return found;
}
