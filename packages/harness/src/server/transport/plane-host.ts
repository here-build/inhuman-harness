import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { AsyncDisposableClass } from "@inhuman.tools/harness-commons";
import type { WebSocketServer } from "ws";

import type { AcceptOptions } from "./accept.js";

/**
 * Shared disposable lifecycle base for local/server daemons serving Electric LiveShape planes.
 * Commands enter exclusively through HTTP oRPC ports (`@/server/rpc/*`).
 */
export abstract class PlaneHost extends AsyncDisposableClass implements Disposable, AsyncDisposable {
  [Symbol.dispose](): void {
    if (this._disposed) return;
    this._disposed = true;
    this.disposeSync();
  }

  protected disposeSync(): void {}

  protected override async disposeAsync(): Promise<void> {}

  abstract accept(
    socket: Duplex,
    request: IncomingMessage,
    head: Buffer,
    wss: WebSocketServer,
    options?: AcceptOptions,
  ): void;
}
