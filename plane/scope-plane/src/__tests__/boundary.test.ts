import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../..", import.meta.url));

const MODEL_PACKAGES = ["runtime/model", "runtime/harness-model"] as const;
const STORAGE = ["tinybase", "@electric-sql/client", "better-sqlite3", "drizzle-orm", "pg"] as const;
const SCOPE_NAMES = ["@inhuman.tools/scope-plane"] as const;
const MODEL_NAMES = ["@inhuman.tools/harness-model"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function depBlock(manifest: Record<string, unknown>, key: string): Record<string, string> {
  const value = manifest[key];
  if (!isRecord(value)) return {};
  const names: Record<string, string> = {};
  for (const [name, spec] of Object.entries(value)) {
    if (typeof spec === "string") names[name] = spec;
  }
  return names;
}

function namesOf(specifier: string, banned: readonly string[]): string | undefined {
  return banned.find((name) => specifier === name || specifier.startsWith(`${name}/`));
}

async function packageManifest(dir: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(join(repo, dir, "package.json"), "utf8"));
  if (!isRecord(parsed)) throw new Error(`${dir} package.json is not an object`);
  return parsed;
}

async function tsFiles(dir: string, options?: { readonly recursive?: boolean }): Promise<string[]> {
  const recursive = options?.recursive ?? true;
  const found: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) found.push(...(await tsFiles(path, options)));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      found.push(path);
    }
  }
  return found;
}

async function importsUnder(
  dir: string,
  options?: { readonly recursive?: boolean },
): Promise<Array<{ file: string; specifier: string }>> {
  const found: Array<{ file: string; specifier: string }> = [];
  const pattern = /from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
  for (const file of await tsFiles(join(repo, dir), options)) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1] || match[2] || match[3];
      if (specifier !== "") found.push({ file: file.slice(repo.length + 1), specifier });
    }
  }
  return found;
}

describe("scope tree boundary", () => {
  it("keeps model packages, browser-safe scope-plane core, and storage adapters cleanly separated", async () => {
    const violations: string[] = [];

    for (const dir of MODEL_PACKAGES) {
      const pkg = await packageManifest(dir);
      const deps = {
        ...depBlock(pkg, "dependencies"),
        ...depBlock(pkg, "devDependencies"),
        ...depBlock(pkg, "peerDependencies"),
      };
      for (const name of [...SCOPE_NAMES, ...STORAGE]) {
        if (namesOf(name, Object.keys(deps)) != null) violations.push(`${dir} depends on ${name}`);
      }
      for (const hit of await importsUnder(`${dir}/src`)) {
        const banned = namesOf(hit.specifier, [...SCOPE_NAMES, ...STORAGE]);
        if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    const scopePkg = await packageManifest("plane/scope-plane");
    const scopeAllDeps = {
      ...depBlock(scopePkg, "dependencies"),
      ...depBlock(scopePkg, "devDependencies"),
      ...depBlock(scopePkg, "peerDependencies"),
    };
    for (const name of MODEL_NAMES) {
      if (namesOf(name, Object.keys(scopeAllDeps)) != null) violations.push(`plane/scope-plane depends on ${name}`);
    }
    for (const hit of await importsUnder("plane/scope-plane/src")) {
      const banned = namesOf(hit.specifier, MODEL_NAMES);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
    }

    // Core browser-safe files directly under plane/scope-plane/src/*.ts must never import DB or Electric drivers.
    for (const hit of await importsUnder("plane/scope-plane/src", { recursive: false })) {
      const banned = namesOf(hit.specifier, [
        "better-sqlite3",
        "drizzle-orm",
        "pg",
        "node:sqlite",
        "@electric-sql/client",
        "@electric-sql/pglite",
        "tinybase",
        "./postgres",
        "./electric",
      ]);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
    }

    // Postgres adapter must not pull Electric or SQLite/TinyBase.
    for (const hit of await importsUnder("plane/scope-plane/src/postgres")) {
      const banned = namesOf(hit.specifier, ["better-sqlite3", "node:sqlite", "@electric-sql/client", "tinybase"]);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
    }

    // Electric adapter must not pull Drizzle, SQLite, or TinyBase.
    for (const hit of await importsUnder("plane/scope-plane/src/electric")) {
      if (namesOf(hit.specifier, ["tinybase", "better-sqlite3", "drizzle-orm"]) != null) {
        violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    const harness = await packageManifest("runtime/harness");
    for (const banned of ["better-sqlite3", "drizzle-orm", "pg", "@electric-sql/client", "tinybase"]) {
      expect(harness.dependencies).not.toHaveProperty(banned);
    }

    for (const dir of ["surfaces/tui/src/sdk", "surfaces/tui/src/tui", "surfaces/web/src"]) {
      for (const hit of await importsUnder(dir)) {
        const banned = namesOf(hit.specifier, [
          "@inhuman.tools/scope-plane/postgres",
          "@inhuman.tools/scope-plane/pglite",
          "@inhuman.tools/scope-plane/electric",
          "tinybase",
          "@electric-sql/client",
          "drizzle-orm",
          "pg",
        ]);
        if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    for (const hit of await importsUnder("runtime/harness/src")) {
      if (!hit.file.includes("/__tests__/")) {
        const runtimeBanned = namesOf(hit.specifier, [
          "@inhuman.tools/scope-plane/electric",
          "@inhuman.tools/rpc/local",
          "@electric-sql/client",
          "drizzle-orm",
          "pg",
          "tinybase",
          "better-sqlite3",
        ]);
        if (runtimeBanned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    for (const dir of ["surfaces/tui/src/sdk", "plane/harness-peer/src"]) {
      for (const hit of await importsUnder(dir)) {
        if (namesOf(hit.specifier, ["@inhuman.tools/rpc/local"]) != null) {
          violations.push(`${hit.file} imports ${hit.specifier}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
