import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import * as serverFx from "./packed-product/fixtures/harness-server.mjs";
import * as webFx from "./packed-product/fixtures/harness-provider-web.mjs";
import * as restFx from "./packed-product/fixtures/rest.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const temps = [];
const importFrom = /(?:from|import)\s+["']([^"']+)["']/g;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git", ".turbo"]);

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function posix(p) {
  return p.split(sep).join("/");
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, out);
    else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function workspaceGlobs() {
  const text = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  return [...text.matchAll(/^\s*-\s+"([^"]+)"/gm)]
    .map((m) => m[1])
    .filter((glob) => glob.endsWith("/*") && !glob.startsWith("internal/") && !glob.startsWith("deploy/"));
}

function collectDirs(baseDir, depth, out) {
  if (!existsSync(baseDir)) return;
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(baseDir, entry.name);
    if (depth === 1) {
      const manifestPath = join(dir, "package.json");
      if (existsSync(manifestPath)) out.push({ dir, manifest: readJson(manifestPath) });
    } else {
      collectDirs(dir, depth - 1, out);
    }
  }
}

function productPackages() {
  const out = [];
  for (const glob of workspaceGlobs()) {
    const parts = glob.split("/");
    const depth = parts.filter((p) => p === "*").length;
    const prefix = parts.filter((p) => p !== "*").join("/");
    collectDirs(join(ROOT, prefix), depth, out);
  }
  return out;
}

function walkRelative(entry, seen = new Set()) {
  const file = entry.endsWith(".ts") ? entry : `${entry}.ts`;
  if (seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  const text = readFileSync(file, "utf8");
  const next = [file];
  for (const match of text.matchAll(importFrom)) {
    const spec = match[1];
    if (!spec.startsWith(".")) continue;
    next.push(...walkRelative(join(dirname(file), spec.replace(/\.js$/, ".ts")), seen));
  }
  return next;
}

function specsOf(files) {
  const specs = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(importFrom)) specs.push({ file, spec: match[1] });
  }
  return specs;
}

function packList(packageDir) {
  const dest = mkdtempSync(join(tmpdir(), "packed-product-"));
  temps.push(dest);
  execFileSync("npm", ["pack", "--pack-destination", dest], {
    cwd: packageDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tarballs = readdirSync(dest).filter((name) => name.endsWith(".tgz"));
  assert.equal(tarballs.length, 1, `expected one tarball in ${packageDir}`);
  const listing = execFileSync("tar", ["-tzf", join(dest, tarballs[0])], { encoding: "utf8" });
  return listing
    .split("\n")
    .map((line) => line.replace(/^package\//, "").replace(/\/$/, ""))
    .filter(Boolean);
}

test("public client barrels do not load composition or providers", () => {
  const forbidden = [...restFx.barrelForbidden, serverFx.compositionNeedle];
  const barrels = [join(ROOT, serverFx.barrel), ...restFx.barrels.map((rel) => join(ROOT, rel))];
  const hits = [];
  for (const barrel of barrels) {
    for (const { file, spec } of specsOf(walkRelative(barrel))) {
      if (forbidden.some((needle) => spec.includes(needle))) {
        hits.push(`${posix(relative(ROOT, file))}: ${spec}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

test("lower packages do not import harness-server/testkit", () => {
  const composition = new Set(restFx.compositionPackages);
  const hits = [];
  for (const pkg of productPackages()) {
    if (composition.has(pkg.manifest.name) || pkg.dir.includes(`${sep}plugins${sep}`)) continue;
    for (const file of walkFiles(pkg.dir)) {
      const text = readFileSync(file, "utf8");
      if (serverFx.testkitSpecifiers.some((needle) => text.includes(needle))) {
        hits.push(posix(relative(ROOT, file)));
      }
    }
  }
  assert.deepEqual(hits, []);
});

test("one harness-model and one connection intern table", () => {
  const models = productPackages().filter((pkg) => pkg.manifest.name === restFx.modelPackage);
  assert.equal(models.length, 1);
  const internFiles = [];
  for (const pkg of productPackages()) {
    for (const file of walkFiles(join(pkg.dir, "src"))) {
      const text = readFileSync(file, "utf8");
      if (text.includes(restFx.internSymbol)) internFiles.push(posix(relative(ROOT, file)));
    }
  }
  assert.deepEqual(internFiles, [restFx.internFile]);
  const connectionsIntern = readFileSync(join(ROOT, restFx.connectionsIntern), "utf8");
  assert.match(connectionsIntern, restFx.connectionsImport);
  assert.doesNotMatch(connectionsIntern, /internByKernel/);
  for (const pkg of productPackages()) {
    const deps = { ...pkg.manifest.dependencies, ...pkg.manifest.devDependencies };
    const spec = deps[restFx.modelPackage];
    if (spec !== undefined) assert.equal(spec, restFx.modelRange, `${pkg.manifest.name} must use the workspace harness-model`);
  }
});

test("packed product files include bins, exports, and shipped assets", () => {
  const byName = new Map(productPackages().map((pkg) => [pkg.manifest.name, pkg]));

  const server = byName.get(serverFx.packageName);
  assert.ok(server);
  assert.equal(server.manifest.bin?.[serverFx.binName], serverFx.binPath);
  for (const key of serverFx.exportPaths) assert.ok(server.manifest.exports[key]);
  assert.deepEqual(server.manifest.files, serverFx.files);
  const serverPacked = packList(server.dir);
  for (const required of serverFx.packedIncludes) {
    assert.ok(serverPacked.includes(required), `${serverFx.packLabel} pack missing ${required}`);
  }

  const cli = byName.get(restFx.cli.packageName);
  assert.ok(cli);
  assert.equal(cli.manifest.bin?.[restFx.cli.binName], restFx.cli.binPath);
  for (const file of restFx.cli.filesInclude) assert.ok(cli.manifest.files.includes(file));
  const cliPacked = packList(cli.dir);
  for (const required of restFx.cli.packedIncludes) {
    assert.ok(cliPacked.includes(required), restFx.cli.packMissing);
  }

  const web = byName.get(webFx.packageName);
  if (web) {
    for (const key of webFx.exportPaths) assert.ok(web.manifest.exports[key]);
  }

  const openai = byName.get(restFx.openai.packageName);
  if (openai) {
    for (const key of restFx.openai.exportPaths) assert.ok(openai.manifest.exports[key]);
  }
});

test("server and wire packages do not depend on rpc-local or @orpc/standard-server-peer", () => {
  const byName = new Map(productPackages().map((pkg) => [pkg.manifest.name, pkg]));
  const isolatedPackages = [
    "@inhuman.tools/harness",
    "@inhuman.tools/harness-contract",
    "@inhuman.tools/harness-tui/sdk",
    "@inhuman.tools/harness-peer/client",
    "@inhuman.tools/harness-peer",
    "@inhuman.tools/turn",
  ];
  for (const name of isolatedPackages) {
    const pkg = byName.get(name);
    assert.ok(pkg, `missing package ${name}`);
    const runtimeDeps = {
      ...pkg.manifest.dependencies,
      ...pkg.manifest.optionalDependencies,
      ...pkg.manifest.peerDependencies,
    };
    assert.equal(runtimeDeps["@inhuman.tools/rpc/local"], undefined, `${name} must not depend on @inhuman.tools/rpc/local`);
    assert.equal(
      runtimeDeps["@orpc/standard-server-peer"],
      undefined,
      `${name} must not depend on @orpc/standard-server-peer`,
    );
  }

  const cli = byName.get("inhuman");
  assert.ok(cli);
  assert.ok(cli.manifest.dependencies?.["@inhuman.tools/rpc/local"], "inhuman must depend on @inhuman.tools/rpc/local");

  const contractPkg = byName.get("@inhuman.tools/harness-contract");
  assert.ok(contractPkg);
  const contractPacked = packList(contractPkg.dir);
  for (const file of contractPacked) {
    assert.ok(!file.startsWith("dist/spec/") && file !== "dist/spec", `harness-contract leaked ${file}`);
    assert.ok(!file.startsWith("src/spec/") && file !== "src/spec", `harness-contract leaked ${file}`);
  }

  const harnessPkg = byName.get("@inhuman.tools/harness");
  assert.ok(harnessPkg);
  const nonTestFiles = walkFiles(join(harnessPkg.dir, "src")).filter(
    (file) => !file.includes(`${sep}__tests__${sep}`) && !file.includes(`${sep}__process__${sep}`),
  );
  const localImports = [];
  for (const { file, spec } of specsOf(nonTestFiles)) {
    if (spec === "@inhuman.tools/rpc/local" || spec.startsWith("@inhuman.tools/rpc/local/")) {
      localImports.push(posix(relative(ROOT, file)));
    }
  }
  for (const file of nonTestFiles) {
    const text = readFileSync(file, "utf8");
    if (/(?:import|require)\s*\(\s*["']@inhuman\.tools\/rpc-local/.test(text)) {
      localImports.push(posix(relative(ROOT, file)));
    }
  }
  assert.deepEqual(localImports, []);
});

test("hermetic server core does not import seed packs or leak .env / unpinned npm installs into Docker image", () => {
  const seedPacks = [
    "@inhuman.tools/plugin-tasks",
    "@inhuman.tools/plugin-fusion",
    "@inhuman.tools/plugin-goal",
    "@inhuman.tools/plugin-offload-tingle",
  ];
  const violations = [];

  for (const layer of ["runtime", "plane"]) {
    const layerDir = join(ROOT, layer);
    if (!existsSync(layerDir)) continue;
    for (const entry of readdirSync(layerDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = join(layerDir, entry.name, "src");
      const files = walkFiles(srcDir).filter(
        (file) =>
          !file.includes(`${sep}__tests__${sep}`) &&
          !file.includes(`${sep}__process__${sep}`) &&
          !file.includes(`${sep}__research__${sep}`),
      );
      for (const { file, spec } of specsOf(files)) {
        if (seedPacks.some((seed) => spec === seed || spec.startsWith(`${seed}/`))) {
          violations.push(`seed-import:${posix(relative(ROOT, file))} -> ${spec}`);
        }
      }
      for (const file of files) {
        const rel = posix(relative(ROOT, file));
        if (rel === "runtime/harness/src/server/daemon/kernel/kernel-package.ts") continue;
        const text = readFileSync(file, "utf8");
        if (text.includes("offload-tingle")) {
          violations.push(`seed-special-case:${rel}`);
        }
      }
    }
  }

  const dockerignoreLines = readFileSync(join(ROOT, ".dockerignore"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  if (!dockerignoreLines.includes(".env") || !dockerignoreLines.includes("**/.env*")) {
    violations.push("dockerignore:missing-.env-exclusion");
  }

  const dockerfile = readFileSync(join(ROOT, "deploy/harness-server/Dockerfile"), "utf8");
  if (/\bnpm\s+install\b/.test(dockerfile)) {
    violations.push("dockerfile:unpinned-npm-install");
  }

  assert.deepEqual(violations, []);
});
