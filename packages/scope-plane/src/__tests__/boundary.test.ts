import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../..", import.meta.url));

const MODEL_PACKAGES = ["packages/model", "packages/harness-model", "packages/expectations"] as const;
const SCOPE_PACKAGES = [
  "packages/scope-plane",
  "packages/scope-plane-electric",
  "packages/scope-plane-sqlite",
  "packages/scope-plane-postgres",
] as const;

const STORAGE = ["tinybase", "@electric-sql/client", "better-sqlite3", "drizzle-orm", "pg"] as const;
const SCOPE_NAMES = [
  "@inhuman.tools/scope-plane",
  "@inhuman.tools/scope-plane-tinybase",
  "@inhuman.tools/scope-plane-electric",
  "@inhuman.tools/scope-plane-sqlite",
  "@inhuman.tools/scope-plane-postgres",
] as const;
const MODEL_NAMES = ["@inhuman.tools/harness-model", "@inhuman.tools/expectations"] as const;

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

async function tsFiles(dir: string): Promise<string[]> {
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
    if (entry.isDirectory()) found.push(...(await tsFiles(path)));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) found.push(path);
  }
  return found;
}

async function importsUnder(dir: string): Promise<Array<{ file: string; specifier: string }>> {
  const found: Array<{ file: string; specifier: string }> = [];
  const pattern = /from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
  for (const file of await tsFiles(join(repo, dir))) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1] || match[2] || match[3];
      if (specifier !== "") found.push({ file: file.slice(repo.length + 1), specifier });
    }
  }
  return found;
}

describe("scope tree boundary", () => {
  it("keeps model packages and the scope packages on opposite sides of the port", async () => {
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

    for (const dir of SCOPE_PACKAGES) {
      const pkg = await packageManifest(dir);
      const deps = {
        ...depBlock(pkg, "dependencies"),
        ...depBlock(pkg, "devDependencies"),
        ...depBlock(pkg, "peerDependencies"),
      };
      for (const name of MODEL_NAMES) {
        if (namesOf(name, Object.keys(deps)) != null) violations.push(`${dir} depends on ${name}`);
      }
      for (const hit of await importsUnder(`${dir}/src`)) {
        const banned = namesOf(hit.specifier, MODEL_NAMES);
        if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    const electric = depBlock(await packageManifest("packages/scope-plane-electric"), "dependencies");
    for (const name of Object.keys(electric)) {
      if (
        name !== "@inhuman.tools/harness-commons" &&
        name !== "@inhuman.tools/harness-contract" &&
        name !== "@inhuman.tools/scope-plane" &&
        name !== "@electric-sql/client"
      ) {
        violations.push(`scope-plane-electric depends on ${name}`);
      }
    }
    const corePkg = await packageManifest("packages/scope-plane");
    const coreAllDeps = {
      ...depBlock(corePkg, "dependencies"),
      ...depBlock(corePkg, "devDependencies"),
      ...depBlock(corePkg, "peerDependencies"),
    };
    for (const banned of ["better-sqlite3", "drizzle-orm", "pg", "@electric-sql/client", "tinybase"]) {
      if (namesOf(banned, Object.keys(coreAllDeps)) != null) {
        violations.push(`packages/scope-plane depends on ${banned}`);
      }
    }
    for (const hit of await importsUnder("packages/scope-plane/src")) {
      const banned = namesOf(hit.specifier, [
        "better-sqlite3",
        "drizzle-orm",
        "pg",
        "node:sqlite",
        "@electric-sql/client",
        "tinybase",
      ]);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
    }

    const sqlitePkg = await packageManifest("packages/scope-plane-sqlite");
    for (const name of Object.keys(depBlock(sqlitePkg, "dependencies"))) {
      if (
        name !== "@inhuman.tools/harness-commons" &&
        name !== "@inhuman.tools/harness-contract" &&
        name !== "@inhuman.tools/scope-plane" &&
        name !== "drizzle-orm"
      ) {
        violations.push(`scope-plane-sqlite runtime depends on ${name}`);
      }
    }
    for (const hit of await importsUnder("packages/scope-plane-sqlite/src")) {
      const banned = namesOf(hit.specifier, ["pg", "@electric-sql/client", "tinybase"]);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
    }

    const postgresPkg = await packageManifest("packages/scope-plane-postgres");
    for (const name of Object.keys(depBlock(postgresPkg, "dependencies"))) {
      if (
        name !== "@inhuman.tools/harness-commons" &&
        name !== "@inhuman.tools/harness-contract" &&
        name !== "@inhuman.tools/scope-plane" &&
        name !== "drizzle-orm"
      ) {
        violations.push(`scope-plane-postgres runtime depends on ${name}`);
      }
    }
    for (const hit of await importsUnder("packages/scope-plane-postgres/src")) {
      const banned = namesOf(hit.specifier, ["better-sqlite3", "node:sqlite", "@electric-sql/client", "tinybase"]);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
    }

    for (const hit of await importsUnder("packages/scope-plane-electric/src")) {
      if (namesOf(hit.specifier, ["tinybase", "better-sqlite3", "drizzle-orm"]) != null) {
        violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    const harness = await packageManifest("packages/harness");
    for (const banned of [
      "better-sqlite3",
      "drizzle-orm",
      "pg",
      "@inhuman.tools/scope-plane-postgres",
      "@inhuman.tools/scope-plane-electric",
      "tinybase",
    ]) {
      expect(harness.dependencies).not.toHaveProperty(banned);
    }
    const harnessDeps = {
      ...depBlock(harness, "dependencies"),
      ...depBlock(harness, "devDependencies"),
      ...depBlock(harness, "peerDependencies"),
    };
    for (const name of ["@inhuman.tools/scope-plane-electric", "@electric-sql/client", "tinybase"]) {
      if (namesOf(name, Object.keys(harnessDeps)) != null) violations.push(`harness depends on ${name}`);
    }
    for (const dir of ["packages/harness-sdk/src", "packages/harness/src/tui"]) {
      for (const hit of await importsUnder(dir)) {
        const banned = namesOf(hit.specifier, [
          "@inhuman.tools/scope-plane-tinybase",
          "@inhuman.tools/scope-plane-electric",
          "tinybase",
          "@electric-sql/client",
        ]);
        if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }
    for (const hit of await importsUnder("packages/harness/src")) {
      const banned = namesOf(hit.specifier, [
        "@inhuman.tools/scope-plane-electric",
        "@electric-sql/client",
        "tinybase",
      ]);
      if (banned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      if (!hit.file.includes("/__tests__/")) {
        const runtimeBanned = namesOf(hit.specifier, [
          "better-sqlite3",
          "drizzle-orm",
          "pg",
          "@inhuman.tools/scope-plane-postgres",
        ]);
        if (runtimeBanned != null) violations.push(`${hit.file} imports ${hit.specifier}`);
      }
    }

    const rootIndex = await readFile(join(repo, "packages/scope-plane/src/index.ts"), "utf8");
    if (/export\s+(?!type\b)[^;]*from\s+["']\.\/(sqlite-database|lane-server)\.js["']/.test(rootIndex)) {
      violations.push("packages/scope-plane/src/index.ts re-exports runtime SQLite modules into browser entry point");
    }

    expect(violations).toEqual([]);
  });
});
