/**
 * Build `harness-core-wasm` for `wasm32-unknown-unknown`, generate `--target web`
 * JS/TS bindings into `packages/harness-core/wasm/`, and optimize the `.wasm`
 * binary with `wasm-opt -Oz` when available.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const manifest = join(workspace, "packages/inhuman/rust/Cargo.toml");
const rawWasm = join(
  workspace,
  "packages/inhuman/rust/target/wasm32-unknown-unknown/release/harness_core_wasm.wasm",
);
const outDir = join(workspace, "packages/harness-core/wasm");
const outWasm = join(outDir, "harness_core_wasm_bg.wasm");

function resolveTool(name) {
  const candidates = [name, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`];
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (check.status === 0) return candidate;
  }
  return null;
}

const wasmBindgen = resolveTool("wasm-bindgen");
if (!wasmBindgen) {
  console.error("harness-core-prebuild: wasm-bindgen not found in PATH or /opt/homebrew/bin");
  process.exit(1);
}

const wasmOpt = resolveTool("wasm-opt");

const built = spawnSync(
  "cargo",
  [
    "build",
    "--manifest-path",
    manifest,
    "-p",
    "harness-core-wasm",
    "--target",
    "wasm32-unknown-unknown",
    "--release",
  ],
  { cwd: workspace, stdio: "inherit" },
);
if (built.status !== 0) process.exit(built.status ?? 1);

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const bindgen = spawnSync(
  wasmBindgen,
  [rawWasm, "--target", "web", "--out-dir", outDir],
  { cwd: workspace, stdio: "inherit" },
);
if (bindgen.status !== 0) process.exit(bindgen.status ?? 1);

const generatedIgnore = join(outDir, ".gitignore");
if (existsSync(generatedIgnore)) rmSync(generatedIgnore, { force: true });

const preOptBytes = statSync(outWasm).size;

if (wasmOpt) {
  const optimized = spawnSync(
    wasmOpt,
    [
      "-Oz",
      "--enable-bulk-memory",
      "--enable-nontrapping-float-to-int",
      "--enable-sign-ext",
      "--enable-mutable-globals",
      "--strip-debug",
      "--strip-producers",
      outWasm,
      "-o",
      outWasm,
    ],
    { cwd: workspace, stdio: "inherit" },
  );
  if (optimized.status !== 0) process.exit(optimized.status ?? 1);
} else {
  console.warn("harness-core-prebuild: wasm-opt not found; skipping -Oz optimization");
}

const finalBytes = statSync(outWasm).size;
console.log(
  `harness-core-prebuild: ${outWasm} (${(preOptBytes / 1024).toFixed(1)} KiB -> ${(finalBytes / 1024).toFixed(1)} KiB, ${finalBytes} bytes)`,
);
