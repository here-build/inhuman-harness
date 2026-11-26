import { describe, expect, it } from "vitest";

import { HARNESS_TABLE_NAMES, MemoryKvStore, columnOf, schemaSql, tables } from "../index.js";

describe("Canonical 13-table contract re-exports & MemoryKvStore (#20)", () => {
  it("exposes all 13 canonical Agent DB tables, columnOf, and Postgres schemaSql()", () => {
    expect(HARNESS_TABLE_NAMES).toEqual([
      "kernel_state",
      "projects",
      "connections",
      "scope_nodes",
      "sessions",
      "pending_approvals",
      "grants",
      "session_turns",
      "session_nodes",
      "session_effects",
      "session_blobs",
      "scm_resources",
      "plugin_state_logs",
    ]);

    for (const table of HARNESS_TABLE_NAMES) {
      expect(tables[table].sql).toBe(table);
      expect(columnOf(table, "kernelId")).toEqual({
        name: "kernelId",
        sql: "kernel_id",
        kind: "string",
        required: true,
      });
    }

    const sql = schemaSql();
    for (const table of HARNESS_TABLE_NAMES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(sql).toContain("ALTER TABLE projects REPLICA IDENTITY FULL;");
    expect(sql).toContain("ALTER TABLE scm_resources REPLICA IDENTITY FULL;");
    expect(sql).toContain("ALTER TABLE plugin_state_logs REPLICA IDENTITY FULL;");
  });

  it("reads and writes kernel state through MemoryKvStore", async () => {
    const store = new MemoryKvStore();
    await store.batch((tx) => {
      tx.set("kernel_state", {
        id: "local",
        kernelId: "k1",
        defaultModel: "sonnet",
        updatedAtMs: 100,
      });
    });
    const row = await store.get("kernel_state", "local");
    expect(row).toMatchObject({
      id: "local",
      kernelId: "k1",
      defaultModel: "sonnet",
      permissionMode: "manual",
      updatedAtMs: 100,
    });
  });
});
