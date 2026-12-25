#!/usr/bin/env node
/**
 * Packs all public workspace packages into `.tgz` tarballs, installs
 * `examples/reference-server/` against those exact tarballs outside the
 * monorepo workspace, brings up PostgreSQL (wal_level=logical), ElectricSQL,
 * and MinIO via Docker Compose, runs `pnpm test:e2e`, and cleans up.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const EXAMPLE_DIR = join(ROOT, "examples", "reference-server");
const COMPOSE_FILE = join(EXAMPLE_DIR, "docker-compose.yml");
const COMPOSE_PROJECT = "inhuman-ref-e2e";

function run(cmd, args, opts = {}) {
  console.log(`\n$ ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function collectPublicPackageDirs() {
  const dirs = [];
  const collect = (absParent, depth) => {
    if (!existsSync(absParent)) return;
    for (const entry of readdirSync(absParent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = join(absParent, entry.name);
      if (depth > 1) {
        collect(child, depth - 1);
        continue;
      }
      const pkgPath = join(child, "package.json");
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (pkg.private === true) continue;
      dirs.push({ dir: child, name: pkg.name });
    }
  };
  for (const [parent, depth] of [
    ["surfaces", 1],
    ["plane", 1],
    ["runtime", 1],
    ["ui", 1],
    ["env-capabilities", 1],
    ["plugins", 1],
    ["other-harness-integrations", 2],
    ["extras", 1],
  ]) {
    collect(join(ROOT, parent), depth);
  }
  return dirs;
}

const workRoot = join(tmpdir(), `inhuman-ref-server-e2e-${process.pid}`);
const tarDir = join(workRoot, "tarballs");
const appDir = join(workRoot, "app");
const storeDir = join(workRoot, "pnpm-store");

mkdirSync(tarDir, { recursive: true });
mkdirSync(appDir, { recursive: true });

let dockerUp = false;

try {
  // 1. Build workspace & pack all public packages
  run("pnpm", ["build"], { cwd: ROOT });

  const publicPkgs = collectPublicPackageDirs();
  console.log(`Packing ${publicPkgs.length} public packages into ${tarDir}...`);
  const overrides = {};
  for (const pkg of publicPkgs) {
    const out = execFileSync("pnpm", ["pack", "--pack-destination", tarDir], {
      cwd: pkg.dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tgzName = out
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.endsWith(".tgz"));
    if (!tgzName) {
      throw new Error(`Could not determine tarball filename from pnpm pack for ${pkg.name}: ${out}`);
    }
    const tgzPath = tgzName.startsWith("/") ? tgzName : join(tarDir, tgzName);
    overrides[pkg.name] = `file:${tgzPath}`;
  }

  // 2. Copy reference-server outside workspace & pin overrides to packed tarballs
  cpSync(EXAMPLE_DIR, appDir, {
    recursive: true,
    filter: (src) => !src.includes("node_modules") && !src.endsWith("/dist"),
  });

  const refPkgPath = join(appDir, "package.json");
  const refPkg = JSON.parse(readFileSync(refPkgPath, "utf8"));
  refPkg.pnpm = {
    ...(refPkg.pnpm ?? {}),
    overrides: {
      ...(refPkg.pnpm?.overrides ?? {}),
      ...overrides,
    },
  };
  writeFileSync(refPkgPath, `${JSON.stringify(refPkg, null, 2)}\n`);

  run("pnpm", ["install", "--ignore-workspace", "--no-frozen-lockfile", `--config.store-dir=${storeDir}`], {
    cwd: appDir,
  });
  run("pnpm", ["build"], { cwd: appDir });

  // 3. Start PostgreSQL, ElectricSQL, and S3 (RustFS) via Docker Compose
  dockerUp = true;
  run(
    "docker",
    ["compose", "-f", COMPOSE_FILE, "-p", COMPOSE_PROJECT, "up", "-d", "--wait", "postgres", "electric", "s3"],
    { cwd: EXAMPLE_DIR },
  );
  run(
    "docker",
    ["compose", "-f", COMPOSE_FILE, "-p", COMPOSE_PROJECT, "up", "--exit-code-from", "s3-init", "s3-init"],
    { cwd: EXAMPLE_DIR },
  );

  // 4. Execute E2E suite against the tarball-installed app + live Docker services
  run("pnpm", ["test:e2e"], { cwd: appDir });
  console.log("\nReference server tarball + Docker E2E suite PASSED!");
} finally {
  if (dockerUp) {
    spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "-p", COMPOSE_PROJECT, "down", "-v", "--remove-orphans"], {
      cwd: EXAMPLE_DIR,
      stdio: "inherit",
    });
  }
  rmSync(workRoot, { recursive: true, force: true });
}
