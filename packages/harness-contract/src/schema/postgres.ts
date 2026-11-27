import { ALL_PG_TABLES, ALL_PG_VIEWS, buildPostgresTableDdl, buildPostgresViewDdl } from "./pg.js";

/**
 * Canonical PostgreSQL + ElectricSQL / PGlite DDL derived from `pg.ts` Drizzle tables and views.
 * Sets `REPLICA IDENTITY FULL` on all 13 canonical tables so ElectricSQL `/v1/shape`
 * streams carry full row context across single-table `WHERE` predicates and deletes.
 */
export const HARNESS_POSTGRES_DDL: readonly string[] = [
  ...ALL_PG_TABLES.flatMap((table) => buildPostgresTableDdl(table)),
  ...ALL_PG_VIEWS.map((view) => buildPostgresViewDdl(view)),
];

export const bootstrapHarnessPostgresSql = `${HARNESS_POSTGRES_DDL.join("\n\n")}\n`;
