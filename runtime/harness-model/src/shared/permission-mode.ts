/** Session tri-state. Not Scheme program ids. */
export const PERMISSION_MODES = ["manual", "auto", "yolo"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export function isPermissionMode(value: string): value is PermissionMode {
  return value === "manual" || value === "auto" || value === "yolo";
}

/** Unknown / empty / `plan` / `act` / `always-approve` → null. */
export function parsePermissionMode(value: unknown): PermissionMode | null {
  return typeof value === "string" && isPermissionMode(value) ? value : null;
}

/** New sessions take a valid project choice, then the kernel choice, then manual. */
export function sessionMintPermissionMode(kernel: string, project: string): PermissionMode {
  return parsePermissionMode(project) ?? parsePermissionMode(kernel) ?? "manual";
}

/** Parse a JSON-encoded `PermissionMode[]` ceiling (`""` or invalid → null = unrestricted). */
export function parseAllowedPermissionModes(json: string): PermissionMode[] | null {
  if (json.trim() === "") return null;
  try {
    const raw: unknown = JSON.parse(json);
    if (!Array.isArray(raw)) return null;
    const out: PermissionMode[] = [];
    for (const item of raw) {
      const parsed = parsePermissionMode(item);
      if (parsed !== null && !out.includes(parsed)) out.push(parsed);
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** Clamp `mode` to the operator-allowed list, preferring `"auto"` when disallowed. */
export function clampPermissionMode(
  mode: PermissionMode,
  allowed: readonly PermissionMode[] | null | undefined,
): PermissionMode {
  if (allowed == null || allowed.length === 0 || allowed.includes(mode)) return mode;
  return allowed.includes("auto") ? "auto" : allowed[0]!;
}
