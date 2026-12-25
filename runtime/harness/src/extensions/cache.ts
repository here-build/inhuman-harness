import { AsyncLocalStorage } from "node:async_hooks";

import type { PinnedBehavior } from "./host.js";
import type { PluginInventory } from "./inventory.js";
import type { ResolvedSurface } from "./manifest.js";

/**
 * Isolated cache for plugin manifests, surfaces, bundled inventories, and pinned bot programs.
 * Owned per-HostRuntimePluginCatalog / MultiKernelRegistry / KernelDaemon rather than a module singleton.
 */
export class PluginArtifactCache {
  readonly immutableRoots = new Set<string>();
  readonly fileTextCache = new Map<string, string>();
  readonly surfaceCache = new Map<string, ResolvedSurface>();
  readonly warmedPaths = new Set<string>();
  readonly bundledInventoryCache = new Map<string, PluginInventory>();
  readonly immutablePinCache = new Map<string, PinnedBehavior>();
  diskReadCount = 0;

  resetDiskReadCount(): void {
    this.diskReadCount = 0;
  }

  clear(): void {
    this.immutableRoots.clear();
    this.fileTextCache.clear();
    this.surfaceCache.clear();
    this.warmedPaths.clear();
    this.bundledInventoryCache.clear();
    this.immutablePinCache.clear();
    this.diskReadCount = 0;
  }
}

export const defaultPluginArtifactCache = new PluginArtifactCache();
const pluginCacheAls = new AsyncLocalStorage<PluginArtifactCache>();

export function activePluginArtifactCache(): PluginArtifactCache {
  return pluginCacheAls.getStore() ?? defaultPluginArtifactCache;
}

export function runWithPluginArtifactCache<T>(cache: PluginArtifactCache, fn: () => T): T {
  return pluginCacheAls.run(cache, fn);
}
