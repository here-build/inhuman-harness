import type { DisposableLike } from "./disposable-bag.js";
import type { ExternalSignal } from "./external-signal.js";
import { HostModel, type CancellableDisposable, type OnSignalOptions, type PhaseCleanup } from "./host-model.js";
import { KeyedHandles } from "./keyed-handles.js";

/**
 * Typed host lifecycle wrapper around a mounted plugin or behavior instance.
 * Bridges external signals, membrane closures, and cancellable hooks to the
 * owning `HostModel`'s repeatable mount/unmount and permanent dispose cycles.
 */
export class PluginModel<TInstance = unknown> extends HostModel {
  readonly pluginName: string;
  readonly #create: () => TInstance;
  readonly #onRelease: ((instance: TInstance) => void) | undefined;
  #instance: TInstance | undefined = undefined;

  constructor(
    pluginName: string,
    options: {
      readonly create: () => TInstance;
      readonly onRelease?: (instance: TInstance) => void;
    },
  ) {
    super();
    this.pluginName = pluginName;
    this.#create = options.create;
    this.#onRelease = options.onRelease;
  }

  get instance(): TInstance | undefined {
    return this.#instance;
  }

  /** Attaches a mount-scoped resource (e.g. a membrane closure or subscription). */
  bindMembrane(closure: () => DisposableLike): this {
    return this.onPhase(closure);
  }

  /** Bridges an `ExternalSignal` so it starts on `mount()` and stops on `unmount()`. */
  bindExternalSignal<T>(signal: ExternalSignal<T>): this {
    return this.onPhase(() => signal.start());
  }

  /** Attaches a MobX reaction tied to the plugin's active mount cycle. */
  watchSignal<T>(
    expr: () => T,
    effect: (value: T, prev: T | undefined) => PhaseCleanup,
    opts?: OnSignalOptions<T>,
  ): this {
    return this.onSignal(expr, effect, opts);
  }

  /** Registers a cancellable hook or intent owned by this plugin lifecycle. */
  registerIntent<T extends CancellableDisposable>(intent: T): T {
    return this.ownIntent(intent);
  }

  protected override onMount(): void {
    const created = this.#create();
    this.#instance = created;
    this.acquire(() => {
      this.#instance = undefined;
      this.#onRelease?.(created);
    });
  }
}

export function createPluginPool<TKey, TModel extends HostModel>(
  factory: (key: TKey) => TModel,
): KeyedHandles<TKey, TModel> {
  return new KeyedHandles(factory);
}
