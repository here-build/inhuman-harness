import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listProcedures } from "@inhuman.tools/rpc-core";
import { createRpcClient } from "@inhuman.tools/rpc-core/client";
import { generateOpenApiSpec } from "@inhuman.tools/rpc-core/openapi";
import { createHarnessRpcHandler, type RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import { afterAll, describe, expect, it } from "vitest";

import { localContract } from "../contract.js";
import { installLocalPlugin, removeLocalPluginFiles } from "../plugin-install.js";
import { createLocalRouter, type LocalRpcPort } from "../server.js";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fakeLocalPort(): LocalRpcPort {
  return {
    daemon: { shutdown: async () => ({ pid: 1234 }) },
    filesystem: { pickDirectory: async () => ({ picked: true, path: "/tmp/demo" }) },
    plugins: {
      install: async (i) => ({ plugin: "demo", npmName: i.spec }),
      remove: async () => ({ removed: true }),
    },
    remote: {
      startLogin: async () => ({ status: "done", result: { email: "a@b.c", machineId: "m1" } }),
      logout: async () => ({ wasLoggedIn: true }),
    },
  };
}

describe("rpc-local", () => {
  it("declares 6 local-only procedures with unique HTTP routes", async () => {
    const entries = listProcedures(localContract);
    expect(entries).toHaveLength(6);
    const routes = entries.map((e) => `${e.procedure["~orpc"].route.method} ${e.procedure["~orpc"].route.path}`);
    expect(new Set(routes).size).toBe(6);
    for (const entry of entries) {
      expect(entry.meta.plane).toBe("local");
      expect(entry.meta.audience).toBe("operator");
      expect(entry.meta.contours).toEqual(["local"]);
      expect(entry.meta.allowRemote).toBe(false);
    }
    const spec = await generateOpenApiSpec({ local: localContract }, { title: "Local", version: "0.4.0" });
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const opCount = Object.values(paths).reduce((sum, item) => sum + Object.keys(item).length, 0);
    expect(Object.keys(paths).length).toBe(5);
    expect(opCount).toBe(6);
  });

  it("allows only local non-remote operator calls and blocks remote/server/client with FORBIDDEN", async () => {
    const handler = createHarnessRpcHandler({ local: createLocalRouter(fakeLocalPort()) });
    let activeCtx: RpcRequestContext = {
      requestId: "r1",
      contour: "local",
      remote: false,
      principal: { tenantId: "local", kernelId: "local", role: "operator" },
    };

    const client = createRpcClient(
      { local: localContract },
      {
        baseUrl: "http://harness.local/rpc",
        fetch: async (req) => {
          const res = await handler.handle(req, activeCtx);
          return res ?? new Response("not found", { status: 404 });
        },
      },
    );

    expect(await client.local.filesystem.pickDirectory({})).toEqual({ picked: true, path: "/tmp/demo" });

    activeCtx = { ...activeCtx, remote: true };
    await expect(client.local.filesystem.pickDirectory({})).rejects.toMatchObject({ code: "FORBIDDEN" });

    activeCtx = { ...activeCtx, remote: false, contour: "server" };
    await expect(client.local.daemon.shutdown({})).rejects.toMatchObject({ code: "FORBIDDEN" });

    activeCtx = {
      requestId: "r2",
      contour: "local",
      remote: false,
      principal: { tenantId: "local", kernelId: "local", role: "client" },
    };
    await expect(client.local.plugins.remove({ plugin: "foo" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("installs seed package into temp kernel and removes plugin files cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "rpc-local-plugin-"));
    const seed = mkdtempSync(join(tmpdir(), "rpc-local-seed-"));
    dirs.push(root, seed);

    writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "@inhuman.tools/plugin-seed", version: "0.4.0" }));
    writeFileSync(join(seed, "plugin.json"), JSON.stringify({ name: "seed-plugin" }));
    mkdirSync(join(root, "node_modules"), { recursive: true });

    const out: string[] = [];
    const err: string[] = [];
    const res = await installLocalPlugin(
      {
        stdout: { write: (s: string) => (out.push(s), true) } as unknown as NodeJS.WritableStream,
        stderr: { write: (s: string) => (err.push(s), true) } as unknown as NodeJS.WritableStream,
        writeErr: (e) => err.push(String(e)),
      },
      root,
      "@inhuman.tools/plugin-seed",
      {
        resolveSeedPackage: (name) => (name === "@inhuman.tools/plugin-seed" ? { root: seed, range: "^0.4.0" } : null),
      },
    );
    expect(res).toEqual({ code: 0, plugin: "seed-plugin", npmName: "@inhuman.tools/plugin-seed" });
    const cfg = JSON.parse(readFileSync(join(root, "config.json"), "utf8")) as { plugins: Record<string, unknown> };
    expect(cfg.plugins["seed-plugin"]).toEqual({});

    removeLocalPluginFiles(root, "@inhuman.tools/plugin-seed");
    expect(existsSync(join(root, "node_modules", "@inhuman.tools", "plugin-seed"))).toBe(false);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@inhuman.tools/plugin-seed"]).toBeUndefined();
  });
});
