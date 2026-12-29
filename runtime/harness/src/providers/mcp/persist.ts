/**
 * MCP persist. Session remember is `SessionRoot.toolAllowlist` /
 * `toolBlocklist` (`connection:tool` → `session` | `always`). Disk
 * Always-read is connection `alwaysAllow` via kernel
 * `connect/always-allow`. Disk forever-deny is connection `tools`
 * `!name` via kernel `connect/exclude-tool`. A grant is not a
 * license without the read floor. Blocklist is hide + deny, not a
 * silent ask→deny.
 */
import type { ConnectionSpec } from "@inhuman.tools/harness-model/expectations";
import { mcpReadFloorAllows, mcpToolListHas, mcpToolRefKey, parseMcpPersistScope } from "@inhuman.tools/harness-model";

import { isMcpDriver } from "./config.js";
import { readField } from "./json.js";

export function alwaysAllowOf(settings: unknown): readonly string[] {
  if (settings == null || typeof settings !== "object") return [];
  return parseAlwaysAllow(readField(settings, "alwaysAllow"));
}

export function parseAlwaysAllow(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((row): row is string => typeof row === "string" && row.trim() !== "");
}

export function mcpSessionPersistAllows(
  connectionKey: string,
  serverToolName: string,
  allowlist: Readonly<Record<string, string>>,
  blocklist: Readonly<Record<string, string>> = {},
): boolean {
  if (mcpToolListHas(blocklist, connectionKey, serverToolName)) return false;
  if (!mcpReadFloorAllows(serverToolName)) return false;
  return parseMcpPersistScope(allowlist[mcpToolRefKey(connectionKey, serverToolName)]) !== undefined;
}

export function mcpSessionPersistDenies(
  connectionKey: string,
  serverToolName: string,
  blocklist: Readonly<Record<string, string>>,
): boolean {
  return mcpToolListHas(blocklist, connectionKey, serverToolName);
}

export function hydrateMcpAlwaysAllows(
  allowlist: Record<string, string>,
  connections: Readonly<Record<string, ConnectionSpec | undefined>>,
): void {
  for (const [id, spec] of Object.entries(connections)) {
    if (spec == null || !isMcpDriver(spec.driver.abilityClaim)) continue;
    for (const name of alwaysAllowOf(spec.configuration)) {
      const key = mcpToolRefKey(id, name);
      if ((allowlist[key] ?? "") === "") allowlist[key] = "always";
    }
  }
}
