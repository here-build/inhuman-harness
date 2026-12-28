/**
 * Transport lives in the sdk; spawning the daemon stays here.
 */
import { step } from "@inhuman.tools/harness-commons/diagnostics";
import { Client, type KernelHandle, type KernelRpc } from "@inhuman.tools/harness-tui/sdk";

import { ensureClient } from "./ensure-client.js";

export async function openKernelRpc(kernelPath: string): Promise<KernelRpc> {
  await ensureClient(kernelPath);
  step(`kernel rpc ${kernelPath}`);
  return Client.rpc(kernelPath);
}

export async function openKernelHandle(kernelPath: string): Promise<KernelHandle> {
  await ensureClient(kernelPath);
  step(`kernel handle ${kernelPath}`);
  return Client.kernel(kernelPath, { projectionOnlyScope: true });
}
