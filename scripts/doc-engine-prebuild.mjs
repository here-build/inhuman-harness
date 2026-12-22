/**
 * Build one doc-engine release binary and copy it into plugins/inhuman-plugin-documents/bin/
 * (and packages/doc-engine-<host>/ if present).
 *
 * Mirrors scripts/qd-prebuild.mjs. Pass --target <rust-triple> to cross-compile;
 * with no flag, builds for the host platform.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const manifest = join(workspace, "plugins/inhuman-plugin-documents/rust/doc-engine/Cargo.toml");

const TARGETS = [
  { rust: "aarch64-apple-darwin", dir: "doc-engine-darwin-arm64", host: "darwin-arm64" },
  { rust: "x86_64-apple-darwin", dir: "doc-engine-darwin-x64", host: "darwin-x64" },
  { rust: "x86_64-unknown-linux-gnu", dir: "doc-engine-linux-x64", host: "linux-x64" },
  { rust: "aarch64-unknown-linux-gnu", dir: "doc-engine-linux-arm64", host: "linux-arm64" },
];

function selected() {
  const index = process.argv.indexOf("--target");
  if (index === -1) {
    const host = `${process.platform}-${process.arch}`;
    const match = TARGETS.find((target) => target.host === host);
    if (!match) {
      throw new Error(`doc-engine-prebuild: no target for ${host}. Pass --target <rust-triple>`);
    }
    return [match];
  }
  const rust = process.argv[index + 1];
  const match = TARGETS.find((target) => target.rust === rust);
  if (!match) {
    throw new Error(
      `doc-engine-prebuild: unknown target ${rust ?? ""}. Known: ${TARGETS.map((target) => target.rust).join(", ")}`,
    );
  }
  return [match];
}

let targets;
try {
  targets = selected();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const binDir = join(workspace, "plugins/inhuman-plugin-documents/bin");
mkdirSync(binDir, { recursive: true });

for (const target of targets) {
  const built = spawnSync(
    "cargo",
    ["build", "--release", "--target", target.rust, "--manifest-path", manifest],
    { cwd: workspace, stdio: "inherit" },
  );
  if (built.status !== 0) process.exit(built.status ?? 1);
  const from = join(workspace, "plugins/inhuman-plugin-documents/rust/doc-engine/target", target.rust, "release", "doc-engine");
  const destinations = [join(binDir, `doc-engine-${target.host}`)];
  const pkgDir = join(workspace, "packages", target.dir);
  if (existsSync(pkgDir)) {
    destinations.push(join(pkgDir, "doc-engine"));
  }
  for (const to of destinations) {
    copyFileSync(from, to);
    chmodSync(to, 0o755);
    if (target.rust.includes("apple")) {
      const signed = spawnSync("codesign", ["--force", "--sign", "-", to], { stdio: "inherit" });
      if (signed.status !== 0) process.exit(signed.status ?? 1);
    }
    console.log(`doc-engine-prebuild: ${target.rust} -> ${to}`);
  }
}
