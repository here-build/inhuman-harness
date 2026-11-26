/**
 * Host protocol: mint a persisted connection from a driver class.
 *
 * ExpectationDriver does not declare this. Drivers that need a conversation
 * implement `static adopt`; {@link adoptDriver} passthroughs settings when
 * the method is absent.
 *
 * `callback("UI", scheme)` parks on the kernel JSON-RPC host and resumes
 * with the answer. Not an elicit protocol.
 */

import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";

export type AdoptCallback = FlowPromptFn;

export type DriverAdoptArgs = {
  name?: string;
  settings?: Record<string, unknown>;
  /** An explicit sign-in replaces credentials even when ordinary discovery needs none. */
  reauthenticate?: boolean;
  /** The adopt request's abort: a client cancel while the driver waits on a browser. */
  signal?: AbortSignal;
  /** Secrets the caller already holds (`connect/adopt` with `secrets`): a driver does not ask for them again. */
  secrets?: Readonly<Record<string, string>>;
  /** Default true; false on server contour to forbid daemon loopback OAuth callbacks (#05). */
  allowLoopback?: boolean;
  /** Per-kernel fixed-port OAuth holder registry to prevent cross-tenant supersede DoS (#05). */
  oauthHolders?: Map<string, () => void>;
};

export type DriverAdoptBags = {
  readonly name?: string;
  readonly settings: Record<string, unknown>;
  readonly secrets: Record<string, string>;
};

type AdoptFn = (args: DriverAdoptArgs, callback: AdoptCallback) => DriverAdoptBags | Promise<DriverAdoptBags>;

export async function adoptDriver(
  connectionClass: object,
  args: DriverAdoptArgs,
  callback: AdoptCallback,
): Promise<DriverAdoptBags> {
  const adopt = (connectionClass as { adopt?: AdoptFn }).adopt;
  if (typeof adopt === "function") return adopt.call(connectionClass, args, callback);
  return { settings: { ...(args.settings ?? {}) }, secrets: {} };
}
