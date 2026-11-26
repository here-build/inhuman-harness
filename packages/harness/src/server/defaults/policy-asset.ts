import { findPackageJSON } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const TURN_PACKAGE = "@inhuman.tools/turn";

/** `name` is a file under `@inhuman.tools/turn/policy`, which this daemon does not ship. */
export function shippedPolicyFile(name: string): string {
  const manifest = findPackageJSON(TURN_PACKAGE, import.meta.url);
  if (manifest === undefined) throw new Error(`${TURN_PACKAGE} is not installed`);
  const policyRoot = join(dirname(manifest), "policy");
  const candidate = resolve(policyRoot, name);
  const rel = relative(policyRoot, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`policy asset path escapes policy root: ${name}`);
  }
  return candidate;
}
