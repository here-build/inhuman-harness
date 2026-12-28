import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

const KERNEL_PACKAGE = {
  name: "harness-kernel",
  private: true,
  dependencies: {},
};

export interface InstallStreams {
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly writeErr: (error: unknown) => void;
}

export interface SeedPackageInfo {
  readonly root: string;
  readonly range: string;
}

export type ResolveSeedPackageFn = (npmName: string) => SeedPackageInfo | null;

export type InstallNpmFn = (options: {
  readonly kernel: string;
  readonly pkg: string;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly resolveSeedPackage?: ResolveSeedPackageFn;
}) => Promise<number>;

/** Atomic read-modify-write for JSON config and manifest files. */
export function adjustJson<T>(path: string, transformer: (value: unknown) => T): T {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
  } catch {
    raw = undefined;
  }
  const next = transformer(raw);
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function installedNpmName(spec: string): string | null {
  try {
    const dir = spec.startsWith("file:") ? fileURLToPath(spec) : spec;
    const raw = readFileSync(join(dir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name !== "" ? parsed.name : null;
  } catch {
    return null;
  }
}

export function packageNameOf(spec: string): string {
  const withoutVersion = spec.startsWith("@")
    ? spec.slice(0, !spec.includes("@", 1) ? spec.length : spec.indexOf("@", 1))
    : spec.split("@")[0]!;
  return withoutVersion;
}

function linkSeedPackage(kernelRoot: string, npmName: string, packageRoot: string): void {
  const dest = join(kernelRoot, "node_modules", npmName);
  mkdirSync(dirname(dest), { recursive: true });
  try {
    if (readlinkSync(dest) === packageRoot) return;
    unlinkSync(dest);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "EINVAL") return;
    if (code !== "ENOENT") throw error;
  }
  symlinkSync(packageRoot, dest);
}

function readInstalledPlugin(kernel: string, npmName: string): { pluginName: string; npmName: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(kernel, "node_modules", npmName, "plugin.json"), "utf8")) as {
      name?: unknown;
    };
    if (typeof parsed.name !== "string" || parsed.name.trim() === "") return null;
    return { pluginName: parsed.name.trim(), npmName };
  } catch {
    return null;
  }
}

function enablePlugin(raw: unknown, pluginName: string): Record<string, unknown> {
  const doc =
    raw != null && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  const plugins =
    doc.plugins != null && typeof doc.plugins === "object" && !Array.isArray(doc.plugins)
      ? { ...(doc.plugins as Record<string, unknown>) }
      : {};
  const current = plugins[pluginName];
  if (current != null && typeof current === "object" && !Array.isArray(current)) {
    const rest = { ...(current as Record<string, unknown>) };
    delete rest.enabled;
    plugins[pluginName] = rest;
  } else {
    plugins[pluginName] = {};
  }
  doc.plugins = plugins;
  return doc;
}

export function adjustKernelRemovedSeeds(kernelRoot: string, action: "record" | "clear", npmName: string): void {
  const name = npmName.trim();
  if (name === "") return;
  const manifest = join(kernelRoot, "package.json");
  adjustJson(manifest, (raw) => {
    const pkg: Record<string, unknown> =
      raw != null && typeof raw === "object" && !Array.isArray(raw)
        ? { ...(raw as Record<string, unknown>) }
        : { ...KERNEL_PACKAGE };
    const rawSeeds = pkg.inhumanRemovedSeeds;
    const existing = Array.isArray(rawSeeds) ? rawSeeds.filter((item): item is string => typeof item === "string") : [];
    const next = new Set(existing);
    if (action === "record") {
      next.add(name);
    } else {
      next.delete(name);
    }
    if (next.size === 0) {
      delete pkg.inhumanRemovedSeeds;
    } else {
      pkg.inhumanRemovedSeeds = [...next].sort();
    }
    return pkg;
  });
}

export function withoutPackageDependency(raw: unknown, npmName: string): Record<string, unknown> {
  const pkg =
    raw != null && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : { ...KERNEL_PACKAGE };
  const deps =
    pkg.dependencies != null && typeof pkg.dependencies === "object" && !Array.isArray(pkg.dependencies)
      ? { ...(pkg.dependencies as Record<string, unknown>) }
      : {};
  delete deps[npmName];
  pkg.dependencies = deps;
  return pkg;
}

function readDependencies(manifestPath: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")) as {
      dependencies?: unknown;
    };
    if (parsed.dependencies != null && typeof parsed.dependencies === "object" && !Array.isArray(parsed.dependencies)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.dependencies)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch {
    /* ignore missing/invalid manifest */
  }
  return {};
}

function isTarballOrUrlSpec(spec: string): boolean {
  return (
    spec.endsWith(".tgz") ||
    spec.endsWith(".tar.gz") ||
    spec.startsWith("file:") ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(spec)
  );
}

function resolveInstalledPackageName(
  kernel: string,
  spec: string,
  beforeDeps: Readonly<Record<string, string>>,
  afterDeps: Readonly<Record<string, string>>,
): string {
  const fromDir = installedNpmName(spec);
  if (fromDir !== null) return fromDir;

  const changed: string[] = [];
  for (const [name, range] of Object.entries(afterDeps)) {
    if (beforeDeps[name] !== range) changed.push(name);
  }
  if (changed.length === 1) return changed[0]!;
  if (changed.length > 1) {
    const withManifest = changed.find((name) => readInstalledPlugin(kernel, name) !== null);
    if (withManifest !== undefined) return withManifest;
    return changed[0]!;
  }

  // Re-installing the exact same .tgz spec leaves afterDeps[name] unchanged; match by basename.
  const base = spec.split(/[\\/]/).pop();
  if (base) {
    const matched = Object.entries(afterDeps).find(([, range]) => range.endsWith(`/${base}`) || range === spec);
    if (matched) return matched[0];
  }

  return packageNameOf(spec);
}

export function streamNpmInstall(options: {
  readonly kernel: string;
  readonly pkg: string;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly resolveSeedPackage?: ResolveSeedPackageFn;
}): Promise<number> {
  if (installedNpmName(options.pkg) === null && !isTarballOrUrlSpec(options.pkg)) {
    const npmName = packageNameOf(options.pkg);
    // Only use the bundled seed shortcut for bare package names without an explicit @version/range.
    if (npmName === options.pkg) {
      const seed = options.resolveSeedPackage?.(npmName) ?? null;
      if (seed !== null) {
        adjustJson(join(options.kernel, "package.json"), (raw) => {
          const pkg =
            raw != null && typeof raw === "object" && !Array.isArray(raw)
              ? { ...(raw as Record<string, unknown>) }
              : { ...KERNEL_PACKAGE };
          const deps =
            pkg.dependencies != null && typeof pkg.dependencies === "object" && !Array.isArray(pkg.dependencies)
              ? { ...(pkg.dependencies as Record<string, unknown>) }
              : {};
          deps[npmName] = seed.range;
          pkg.dependencies = deps;
          return pkg;
        });
        linkSeedPackage(options.kernel, npmName, seed.root);
        return Promise.resolve(0);
      }
    }
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve) => {
    const child = spawn(npm, ["install", "--save", "--ignore-scripts", options.pkg], {
      cwd: options.kernel,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.pipe(options.stdout, { end: false });
    child.stderr?.pipe(options.stderr, { end: false });
    child.on("error", (error) => {
      options.stderr.write(`${error.message}\n`);
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * Install an npm plugin (or local path / seed package) into `kernelRoot` and enable it in `config.json`.
 */
export async function installLocalPlugin(
  streams: InstallStreams,
  kernel: string,
  pkg: string,
  options?: {
    readonly npm?: InstallNpmFn;
    readonly resolveSeedPackage?: ResolveSeedPackageFn;
  },
): Promise<{ readonly code: number; readonly plugin?: string; readonly npmName?: string }> {
  const spec = pkg.trim();
  if (spec === "") {
    streams.writeErr("inhuman install requires a package");
    return { code: 2 };
  }
  mkdirSync(kernel, { recursive: true });
  const manifest = join(kernel, "package.json");
  if (!existsSync(manifest)) {
    writeFileSync(manifest, `${JSON.stringify(KERNEL_PACKAGE, null, 2)}\n`);
  }
  const beforeDeps = readDependencies(manifest);
  const runNpm = options?.npm ?? streamNpmInstall;
  const code = await runNpm({
    kernel,
    pkg: spec,
    stdout: streams.stdout,
    stderr: streams.stderr,
    resolveSeedPackage: options?.resolveSeedPackage,
  });
  if (code !== 0) return { code: code || 1 };

  const afterDeps = readDependencies(manifest);
  const wanted = resolveInstalledPackageName(kernel, spec, beforeDeps, afterDeps);
  const installed = readInstalledPlugin(kernel, wanted);
  if (installed === null) {
    if (!(wanted in beforeDeps)) {
      removeLocalPluginFiles(kernel, wanted);
    } else if (beforeDeps[wanted] !== afterDeps[wanted]) {
      const prevRange = beforeDeps[wanted]!;
      adjustJson(manifest, (raw) => {
        const doc =
          raw != null && typeof raw === "object" && !Array.isArray(raw)
            ? { ...(raw as Record<string, unknown>) }
            : { ...KERNEL_PACKAGE };
        const deps =
          doc.dependencies != null && typeof doc.dependencies === "object" && !Array.isArray(doc.dependencies)
            ? { ...(doc.dependencies as Record<string, unknown>) }
            : {};
        deps[wanted] = prevRange;
        doc.dependencies = deps;
        return doc;
      });
    }
    streams.writeErr(`installed ${spec} (${wanted}) has no plugin.json — not an inhuman plugin; rolled back`);
    return { code: 1 };
  }
  adjustKernelRemovedSeeds(kernel, "clear", installed.npmName);
  adjustJson(join(kernel, "config.json"), (raw) => enablePlugin(raw, installed.pluginName));
  streams.stdout.write(`enabled plugin \`${installed.pluginName}\` from \`${installed.npmName}\`\n`);
  return { code: 0, plugin: installed.pluginName, npmName: installed.npmName };
}

/** Uninstall a third-party plugin's files and package.json dependency from `kernelRoot`. */
export function removeLocalPluginFiles(kernelRoot: string, npmName: string): void {
  adjustJson(join(kernelRoot, "package.json"), (raw) => withoutPackageDependency(raw, npmName));
  if (npmName !== "") {
    rmSync(join(kernelRoot, "node_modules", ...npmName.split("/")), { recursive: true, force: true });
  }
}

export function captureInstallStreams(): { readonly streams: InstallStreams; stderr(): string } {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.resume();
  const chunks: Buffer[] = [];
  stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    streams: {
      stdout,
      stderr,
      writeErr: (error: unknown) => {
        stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      },
    },
    stderr: () => Buffer.concat(chunks).toString("utf8"),
  };
}
