import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const URI_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function assertLocalFsPath(target: string, label: string): string {
  const trimmed = target.trim();
  if (trimmed === "" || URI_SCHEME.test(trimmed) || !isAbsolute(trimmed)) {
    throw new Error(`${label}: expected an absolute local path, got ${JSON.stringify(target)}`);
  }
  return target;
}

/** Home API. Tests isolate under the kernel root (`VITEST`) or `INHUMAN_HOME`. */
export function defaultBotsHome(kernelRoot: string): string {
  const trimmedRoot = kernelRoot.trim();
  if (trimmedRoot !== "" && URI_SCHEME.test(trimmedRoot)) {
    throw new Error(`defaultBotsHome: expected a local kernel root, got ${JSON.stringify(kernelRoot)}`);
  }
  const override = process.env.INHUMAN_HOME?.trim();
  if (override !== undefined && override !== "") {
    return assertLocalFsPath(join(override, "bots"), "defaultBotsHome(INHUMAN_HOME)");
  }
  if (process.env.VITEST) {
    assertLocalFsPath(kernelRoot, "defaultBotsHome(kernelRoot)");
    return join(kernelRoot, "bots-home");
  }
  return assertLocalFsPath(join(homedir(), ".inhuman", "bots"), "defaultBotsHome(homedir)");
}

export function projectBotsDir(projectPath: string): string {
  assertLocalFsPath(projectPath, "projectBotsDir");
  return join(projectPath, ".inhuman", "bots");
}
