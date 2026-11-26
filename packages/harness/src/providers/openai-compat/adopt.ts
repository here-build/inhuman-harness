/**
 * Host protocol: mint a persisted connection from a driver class.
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
  signal?: AbortSignal;
  secrets?: Readonly<Record<string, string>>;
};

export type DriverAdoptBags = {
  readonly name?: string;
  readonly settings: Record<string, unknown>;
  readonly secrets: Record<string, string>;
};

export function asAdoptString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
