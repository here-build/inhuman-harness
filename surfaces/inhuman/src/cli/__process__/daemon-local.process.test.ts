import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { daemonRunning, stop } from "@inhuman.tools/harness";
import { Client } from "@inhuman.tools/harness-sdk";
import { isRpcContractError } from "@inhuman.tools/rpc-core";
import { localContract } from "@inhuman.tools/rpc-local";
import { describe, expect, it, onTestFinished } from "vitest";

import { ensureClient } from "../ensure-client.js";

const TIMEOUT = 30_000;

describe("spawned CLI daemon mounts local plane", () => {
  it(
    "spawns daemon-boot.js via ensureClient, serves localContract, and shuts down via stop()",
    async () => {
      const kernel = await mkdtemp(join(tmpdir(), "inhuman-local-daemon-"));
      onTestFinished(async () => {
        await stop(kernel).catch(() => undefined);
        await rm(kernel, { recursive: true, force: true, maxRetries: 10 });
      });

      await ensureClient(kernel);
      expect(await daemonRunning(kernel)).toBe(true);

      {
        await using rpc = await Client.rpc(kernel);
        const local = rpc.createPlaneClient(localContract);

        expect(await local.remote.logout({})).toEqual({ wasLoggedIn: false });

        const builtinErr = await local.plugins.remove({ plugin: "metadata" }).catch((error: unknown) => error);
        expect(isRpcContractError(builtinErr)).toBe(true);
        expect(builtinErr).toMatchObject({ code: "FORBIDDEN", status: 403 });

        const missingErr = await local.plugins.remove({ plugin: "no-such-plugin" }).catch((error: unknown) => error);
        expect(isRpcContractError(missingErr)).toBe(true);
        expect(missingErr).toMatchObject({ code: "NOT_FOUND", status: 404 });
      }
      await stop(kernel);
      expect(await daemonRunning(kernel)).toBe(false);
    },
    TIMEOUT,
  );
});
