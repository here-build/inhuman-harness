import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { installLocalPlugin, removeLocalPluginFiles } from "../plugin-install.js";

describe("rpc-local", () => {
  it("installs seed package into temp kernel and removes plugin files cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "rpc-local-plugin-"));
    const seed = mkdtempSync(join(tmpdir(), "rpc-local-seed-"));
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(seed, { recursive: true, force: true });
    });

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
    const cfg = JSON.parse(readFileSync(join(root, "config.json"), "utf8")) as { plugins: Record<string, unknown> };

    removeLocalPluginFiles(root, "@inhuman.tools/plugin-seed");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };

    expect({
      install: res,
      pluginConfig: cfg.plugins["seed-plugin"],
      dirExistsAfterRemove: existsSync(join(root, "node_modules", "@inhuman.tools", "plugin-seed")),
      depAfterRemove: pkg.dependencies["@inhuman.tools/plugin-seed"],
    }).toEqual({
      install: { code: 0, plugin: "seed-plugin", npmName: "@inhuman.tools/plugin-seed" },
      pluginConfig: {},
      dirExistsAfterRemove: false,
      depAfterRemove: undefined,
    });
  });
});
