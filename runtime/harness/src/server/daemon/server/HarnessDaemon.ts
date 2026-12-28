import { realpathSync } from "node:fs";

import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import type { InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { observable } from "mobx";

import { HTTPServer } from "./HTTPServer.js";
import type { ExtraRpcPlanesFactory } from "../../rpc/handler.js";
import { KernelDaemon } from "../kernel/KernelDaemon.js";
import { remoteLoggedIn } from "../kernel/remote-access.js";
import { ProjectDaemon } from "../project/ProjectDaemon.js";
import type { SessionDaemon } from "../session/SessionDaemon.js";

export type HarnessDaemonOptions = {
  readonly onShutdown?: () => void;
  readonly runtimePlugins?: Readonly<Record<string, InhumanPlugin>>;
  readonly extraRpcPlanes?: ExtraRpcPlanesFactory;
};

export class HarnessDaemon extends AsyncDisposableClass {
  readonly server: HTTPServer = new HTTPServer(this);
  @observable.ref accessor kernelHost: KernelDaemon | null = null;
  @observable.shallow accessor projects: Record<string, ProjectDaemon> = {};
  readonly #onShutdown: (() => void) | undefined;
  readonly #runtimePlugins: Readonly<Record<string, InhumanPlugin>> | undefined;
  readonly #extraRpcPlanes: ExtraRpcPlanesFactory | undefined;

  constructor(
    readonly root: string,
    options?: HarnessDaemonOptions,
  ) {
    super();
    this.#onShutdown = options?.onShutdown;
    this.#runtimePlugins = options?.runtimePlugins;
    this.#extraRpcPlanes = options?.extraRpcPlanes;
  }

  requestShutdown(): void {
    this.#onShutdown?.();
  }

  @disposableGuard
  async listen(): Promise<void> {
    await this.server.listen();
    // The remote connector lives in the kernel, which otherwise boots on the first client.
    if (remoteLoggedIn(this.root)) {
      this.kernel().catch((error: unknown) => fail("remote boot", error));
    }
  }

  /** A rejected boot or load is evicted, so the next call tries again. */
  @disposableGuard
  async kernel(): Promise<KernelDaemon> {
    const kernel = (this.kernelHost ??= new KernelDaemon({
      root: this.root,
      remoteDaemonToken: () => this.server.remoteToken,
      ...(this.#runtimePlugins !== undefined ? { runtimePlugins: this.#runtimePlugins } : {}),
      ...(this.#extraRpcPlanes !== undefined ? { extraRpcPlanes: this.#extraRpcPlanes } : {}),
      onShutdown: () => this.requestShutdown(),
    }));
    try {
      await kernel.ready;
    } catch (error) {
      if (this.kernelHost === kernel) this.kernelHost = null;
      throw error;
    }
    return kernel;
  }

  @disposableGuard
  async project(workspacePath: string): Promise<ProjectDaemon> {
    const kernel = await this.kernel();
    const path = kernel.resolveProjectKey(workspacePath) ?? realpathSync(workspacePath);
    const held = this.projects[path];
    if (held !== undefined && held.closed) {
      delete this.projects[path];
    }
    const project = (this.projects[path] ??= kernel.project(path));
    try {
      await project.ready;
    } catch (error) {
      if (this.projects[path] === project) delete this.projects[path];
      throw error;
    }
    return project;
  }

  /** Restore by id. Missing id is undefined — does not mint. */
  @disposableGuard
  async attachSession(sessionId: string): Promise<SessionDaemon | undefined> {
    const kernel = await this.kernel();
    return kernel.attachSession(sessionId);
  }

  /** The kernel owns every project here; its dispose parks, persists, and disposes them. */
  protected override async disposeAsync(): Promise<void> {
    await this.server[Symbol.asyncDispose]();
    await this.kernelHost?.[Symbol.asyncDispose]();
    this.projects = {};
    this.kernelHost = null;
  }
}
