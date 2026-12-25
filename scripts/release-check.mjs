// Release closure check: everything `inhuman` needs at runtime must be publishable,
// and no public workspace package may depend on a private one.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "inhuman";
const DEP_FIELDS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"];

function normalizeRel(p) {
  return String(p).replace(/^\.\//, "").replace(/\/+$/, "");
}

function isPlatformBinaryPackage(manifest) {
  return Array.isArray(manifest.os) || Array.isArray(manifest.cpu);
}

function isBuildOutputPath(entry) {
  const norm = normalizeRel(entry);
  return norm === "dist" || norm.startsWith("dist/") || norm === "build" || norm.startsWith("build/");
}

function collectExportTargets(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      collectExportTargets(child, out);
    }
  }
  return out;
}

function entrypointTargets(manifest) {
  const targets = [];
  if (typeof manifest.main === "string") targets.push(["main", manifest.main]);
  if (typeof manifest.bin === "string") targets.push(["bin", manifest.bin]);
  else if (manifest.bin !== null && typeof manifest.bin === "object") {
    for (const [binName, target] of Object.entries(manifest.bin)) {
      if (typeof target === "string") targets.push([`bin.${binName}`, target]);
    }
  }
  if (typeof manifest.exports === "string") {
    targets.push(["exports", manifest.exports]);
  } else if (manifest.exports !== null && typeof manifest.exports === "object") {
    for (const [subpath, val] of Object.entries(manifest.exports)) {
      for (const target of collectExportTargets(val)) {
        targets.push([`exports[${subpath}]`, target]);
      }
    }
  }
  return targets;
}

function coveredByFiles(target, allFilesEntries) {
  const norm = normalizeRel(target);
  if (norm === "package.json") return true;
  return allFilesEntries.some((rawEntry) => {
    if (typeof rawEntry !== "string" || rawEntry.startsWith("!")) return false;
    const entry = normalizeRel(rawEntry);
    if (entry === "") return false;
    const globBase = entry.replace(/(?:\/\*\*)+(\/\*)?$/, "").replace(/\/\*$/, "");
    if (!/[*?]/.test(globBase)) {
      return norm === globBase || norm.startsWith(`${globBase}/`);
    }
    return false;
  });
}

function workspaceGlobs() {
  const text = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  return [...text.matchAll(/^\s*-\s+"([^"]+)"/gm)].map((m) => m[1]).filter((g) => g.endsWith("/*"));
}

function walkGlobDirs(baseDir, relPrefix, depth, visit) {
  if (!existsSync(baseDir)) return;
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const abs = join(baseDir, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (depth === 1) {
      visit(abs, rel);
    } else {
      walkGlobDirs(abs, rel, depth - 1, visit);
    }
  }
}

export function loadWorkspace() {
  const byName = new Map();
  for (const glob of workspaceGlobs()) {
    const parts = glob.split("/");
    const depth = parts.filter((p) => p === "*").length;
    const prefix = parts.filter((p) => p !== "*").join("/");
    walkGlobDirs(join(ROOT, prefix), prefix, depth, (abs, rel) => {
      const file = join(abs, "package.json");
      if (!existsSync(file)) return;
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      if (manifest.name) byName.set(manifest.name, { dir: rel, manifest });
    });
  }
  return byName;
}

// Runtime dependency names of a manifest that resolve to workspace packages.
function runtimeDeps(manifest, ws) {
  const names = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
  const optionalPeers = manifest.peerDependenciesMeta ?? {};
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    if (!optionalPeers[name]?.optional) names.add(name);
  }
  return [...names].filter((n) => ws.has(n));
}

function allDeps(manifest, ws) {
  const names = new Set();
  for (const field of DEP_FIELDS) for (const n of Object.keys(manifest[field] ?? {})) if (ws.has(n)) names.add(n);
  return [...names];
}

function hasLicenseFile(pkgRoot) {
  return readdirSync(pkgRoot).some((entry) => /^license/i.test(entry));
}

function checkPublicPackageConventions(name, dir, manifest, problems) {
  const pkgRoot = join(ROOT, dir);
  if (!existsSync(join(pkgRoot, "README.md"))) {
    problems.push(`${name} is public but missing README.md (${dir})`);
  }
  if (!hasLicenseFile(pkgRoot)) {
    problems.push(`${name} is public but missing LICENSE* (${dir})`);
  }
  if (typeof manifest.engines?.node !== "string" || manifest.engines.node.trim() === "") {
    problems.push(`${name} is missing engines.node (${dir})`);
  }
  if (Array.isArray(manifest.files)) {
    const bareDirNegation = manifest.files.find((f) => typeof f === "string" && /^!.*\/__[a-z0-9_-]+__$/i.test(f));
    if (bareDirNegation !== undefined) {
      problems.push(`${name} uses "${bareDirNegation}" without "/**" (${dir})`);
    }
  }
  const pluginJsonPath = join(pkgRoot, "plugin.json");
  if (existsSync(pluginJsonPath)) {
    const pluginManifest = JSON.parse(readFileSync(pluginJsonPath, "utf8"));
    if (pluginManifest.version !== manifest.version) {
      problems.push(
        `${name} plugin.json version (${String(pluginManifest.version)}) does not match package.json (${manifest.version})`,
      );
    }
  }
}

export function checkRelease({ checkBuiltArtifacts = false } = {}) {
  const ws = loadWorkspace();
  const problems = [];
  if (!ws.has(ENTRY)) return { closure: [], problems: [`entry package "${ENTRY}" not found`], ws };

  const closure = new Map();
  const queue = [ENTRY];
  while (queue.length) {
    const name = queue.pop();
    if (closure.has(name)) continue;
    const { dir, manifest } = ws.get(name);
    closure.set(name, { dir, manifest });
    queue.push(...runtimeDeps(manifest, ws));
  }

  for (const [name, { dir, manifest }] of closure) {
    if (manifest.private) problems.push(`${name} is in the runtime closure of ${ENTRY} but is private`);
    if (manifest.publishConfig?.access !== "public") problems.push(`${name} has no publishConfig.access: public`);
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) problems.push(`${name} has no "files"`);
    if (!manifest.version) problems.push(`${name} has no version`);
    if (Array.isArray(manifest.files)) {
      const included = manifest.files
        .filter((f) => typeof f === "string" && !f.startsWith("!") && !/[*?]/.test(f))
        .map(normalizeRel)
        .filter(Boolean);
      const pkgRoot = join(ROOT, dir);
      const platformPkg = isPlatformBinaryPackage(manifest);

      for (const entry of included) {
        if (!platformPkg && (!isBuildOutputPath(entry) || checkBuiltArtifacts)) {
          if (!existsSync(join(pkgRoot, entry))) {
            problems.push(`${name} declares missing "files" entry "${entry}" (${dir})`);
          }
        }
      }

      for (const [kind, target] of entrypointTargets(manifest)) {
        if (!coveredByFiles(target, manifest.files)) {
          problems.push(`${name} ${kind} target "${target}" is not covered by "files"`);
        }
        if (checkBuiltArtifacts && !platformPkg && !target.includes("*") && !existsSync(join(pkgRoot, target))) {
          problems.push(`${name} ${kind} target "${target}" is missing on disk (${dir})`);
        }
      }
    }
    for (const dep of allDeps(manifest, ws)) {
      if (ws.get(dep).manifest.private && runtimeDeps(manifest, ws).includes(dep)) {
        problems.push(`${name} depends on private workspace package ${dep}`);
      }
    }
  }

  // Public packages outside the closure would also be published by `pnpm -r publish`.
  for (const [name, { dir, manifest }] of ws) {
    if (manifest.private) continue;
    checkPublicPackageConventions(name, dir, manifest, problems);
    if (closure.has(name)) continue;
    if (manifest.publishConfig?.access !== "public") {
      problems.push(`${name} (public, outside the closure) has no publishConfig.access: public`);
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      problems.push(`${name} (public, outside the closure) has no "files"`);
    } else {
      const pkgRoot = join(ROOT, dir);
      const platformPkg = isPlatformBinaryPackage(manifest);
      const included = manifest.files
        .filter((f) => typeof f === "string" && !f.startsWith("!") && !/[*?]/.test(f))
        .map(normalizeRel)
        .filter(Boolean);
      for (const entry of included) {
        if (!platformPkg && (!isBuildOutputPath(entry) || checkBuiltArtifacts)) {
          if (!existsSync(join(pkgRoot, entry))) {
            problems.push(`${name} declares missing "files" entry "${entry}" (${dir})`);
          }
        }
      }
      for (const [kind, target] of entrypointTargets(manifest)) {
        if (!coveredByFiles(target, manifest.files)) {
          problems.push(`${name} ${kind} target "${target}" is not covered by "files"`);
        }
        if (checkBuiltArtifacts && !platformPkg && !target.includes("*") && !existsSync(join(pkgRoot, target))) {
          problems.push(`${name} ${kind} target "${target}" is missing on disk (${dir})`);
        }
      }
    }
    for (const dep of runtimeDeps(manifest, ws)) {
      if (ws.get(dep).manifest.private) problems.push(`${name} (public, outside the closure) depends on private ${dep}`);
    }
  }

  return { closure: [...closure].map(([name, { manifest: m }]) => `${name}@${m.version}`).sort(), problems, ws };
}

async function checkNpmRegistryAvailability(ws) {
  const unpublished = [];
  for (const [name, { manifest }] of ws) {
    if (manifest.private) continue;
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(manifest.version)}`, {
      method: "HEAD",
    });
    if (res.status === 404) unpublished.push(`${name}@${manifest.version}`);
  }
  return unpublished;
}

// Packages `pnpm -r publish` would try to publish: every non-private workspace package.
export function publishable(ws) {
  return [...ws].filter(([, { manifest }]) => !manifest.private).map(([n, { manifest }]) => `${n}@${manifest.version}`).sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const checkBuiltArtifacts = process.argv.includes("--check-artifacts");
  const checkRegistry = process.argv.includes("--check-registry");
  const { closure, problems, ws } = checkRelease({ checkBuiltArtifacts });
  console.log(`Runtime closure of ${ENTRY} (${closure.length}):`);
  for (const line of closure) console.log(`  ${line}`);
  const all = publishable(ws);
  console.log(`\nWould be published by pnpm -r publish (${all.length}):`);
  for (const line of all) console.log(`  ${line}`);
  if (checkRegistry) {
    const unpublished = await checkNpmRegistryAvailability(ws);
    console.log(`\nNot yet on npm (${unpublished.length}):`);
    for (const line of unpublished) console.log(`  ${line}`);
  }
  if (problems.length) {
    console.error(`\nRelease check failed:`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log("\nRelease check passed.");
}
