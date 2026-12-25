import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ensure, type EnsureOptions } from "@inhuman.tools/harness";

const siblingEntry = fileURLToPath(new URL("daemon-boot.js", import.meta.url));
const builtEntry = fileURLToPath(new URL("../../dist/cli/daemon-boot.js", import.meta.url));

export function clientDaemonEntryPath(): string {
  return existsSync(siblingEntry) ? siblingEntry : builtEntry;
}

export async function ensureClient(root?: string, options?: Omit<EnsureOptions, "entry">): Promise<void> {
  await ensure(root, { ...options, entry: clientDaemonEntryPath() });
}
