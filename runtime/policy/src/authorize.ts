import { ErrorWithInvariant } from "@inhuman.tools/error-with-invariant";

import { AUTHORIZE_PROGRAM_SOURCE } from "./generated/authorize-program.js";

export class DecideError extends ErrorWithInvariant {
  override readonly name = "DecideError";
}

function readNodeFileSync(file: string): string {
  const proc =
    typeof process === "undefined" ? undefined : (process as { readonly getBuiltinModule?: (id: string) => unknown });
  const fs = proc?.getBuiltinModule?.("node:fs") as
    { readonly readFileSync?: (path: string, enc: "utf8") => string } | undefined;
  if (typeof fs?.readFileSync !== "function") {
    throw new DecideError(`cannot read POLICY_AUTHORIZE path in this runtime: ${file}`);
  }
  return fs.readFileSync(file, "utf8");
}

export function authorizationProgram(): string {
  return AUTHORIZE_PROGRAM_SOURCE;
}

/** A set `POLICY_AUTHORIZE` that cannot be read is an error, not the dist script. */
export function authorizationSource(override?: string, env?: NodeJS.ProcessEnv): string {
  const inline = override?.trim();
  if (inline) return inline;
  const file = env?.POLICY_AUTHORIZE?.trim();
  if (file === undefined || file === "") return AUTHORIZE_PROGRAM_SOURCE;
  let text: string;
  try {
    text = readNodeFileSync(file);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT") throw new DecideError(`authorization program not found: ${file}`);
    throw error;
  }
  const source = text.trim();
  if (source === "") throw new DecideError("authorization program is empty");
  return text;
}
